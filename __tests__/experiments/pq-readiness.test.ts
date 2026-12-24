import { describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";

import {
  ED25519_VECTORS,
  median,
  renderReadiness,
  runReadiness,
  type ReadinessReport,
} from "../../src/experiments/pq/readiness";
import {
  ML_DSA_SEED_PKCS8_TAIL,
  ed25519Scheme,
  ed25519SurrogateScheme,
  mlDsaScheme,
  type MlDsaName,
  type SignatureScheme,
} from "../../src/experiments/pq/schemes";

/**
 * The harness judges a runtime. On this runtime the PQ leg either exists (a maintained ML-DSA
 * implementation) or it does not; both are legitimate outcomes and the verdict must say which,
 * never blur the two. The stand-in only exercises mechanics and can never earn a PASS.
 */
const surrogate: SignatureScheme = ed25519SurrogateScheme();

function report(over: Parameters<typeof runReadiness>[0] = {}): ReadinessReport {
  return runReadiness({ samples: 8, ...over });
}

describe("RR-1 the verdict is honest about the runtime", () => {
  test("an unavailable PQ leg makes the run INCONCLUSIVE, never PASS", () => {
    const result = report({ pqScheme: { ...mlDsaScheme("ml-dsa-65"), available: () => false } });
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.reasons.join(" ")).toContain("unavailable");
    for (const entry of result.benchmark) {
      if (entry.mode === "classical-only") continue;
      expect(entry.status).toBe("unavailable");
      expect(entry.envelopeBytes).toBeNull();
      expect(entry.missingSchemes).toEqual(["ml-dsa-65"]);
    }
  });

  test("classical-only is measured on a runtime without ML-DSA, hybrid stays unavailable", () => {
    // The reviewer's fixture: Ed25519 works, ML-DSA does not. The baseline must be a measured row,
    // the PQ-dependent rows must say which scheme they are missing, and the verdict stays
    // INCONCLUSIVE because the hybrid question was not answered.
    const result = report({ pqScheme: { ...mlDsaScheme("ml-dsa-65"), available: () => false } });
    const byMode = Object.fromEntries(result.benchmark.map((entry) => [entry.mode, entry]));
    expect(Object.keys(byMode).sort()).toEqual(["classical-only", "hybrid-required", "pq-only"]);

    const classical = byMode["classical-only"]!;
    expect(classical.status).toBe("measured");
    expect(classical.envelopeBytes).toBeGreaterThan(0);
    expect(classical.persistedBytes).toBeGreaterThan(classical.envelopeBytes!);
    expect(classical.signMedianMicros).toBeGreaterThan(0);
    expect(classical.verifyMedianMicros).toBeGreaterThan(0);
    expect(classical.samples).toBe(8);
    expect(classical.missingSchemes).toEqual([]);

    expect(byMode["pq-only"]!.status).toBe("unavailable");
    expect(byMode["hybrid-required"]!.status).toBe("unavailable");
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.checks.find((check) => check.id === "self-verification-classical-only")?.ok).toBe(true);
  });

  test("an injected adapter that merely claims the ML-DSA id cannot earn a PASS", () => {
    // Same id, same sizes, working crypto — but not the adapter built for the platform provider,
    // so its completed checks cannot support a standard-implementation verdict.
    const impostor: SignatureScheme = { ...surrogate, id: "ml-dsa-65" };
    const result = report({ pqScheme: impostor });
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.reasons.join(" ")).toContain("stand-in");
  });

  test("a stand-in labelled as PQ cannot earn a PASS", () => {
    const result = report({ pqScheme: surrogate });
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.reasons.join(" ")).toContain("stand-in");
    expect(result.availability.find((c) => c.id === "pq-available")?.ok).toBe(true);
  });

  test("the real runtime reports its own facts and either a real ML-DSA verdict or a refusal", () => {
    const result = runReadiness({ samples: 4 });
    expect(result.runtime.runtime).toBe("bun");
    expect(result.runtime.runtimeVersion).toBe(Bun.version);
    expect(result.runtime.platform).toBe(process.platform);
    expect(result.runtime.cpuCount).toBeGreaterThan(0);
    const pq = result.schemes.find((scheme) => scheme.role === "post-quantum");
    expect(pq?.id).toBe("ml-dsa-65");
    if (pq?.available) expect(result.verdict).not.toBe("INCONCLUSIVE");
    else expect(result.verdict).toBe("INCONCLUSIVE");
  });

  test("a stand-in and the real algorithm are never both claimed as ML-DSA", () => {
    const result = report({ pqScheme: surrogate });
    expect(result.schemes.some((scheme) => scheme.id === "ml-dsa-65")).toBe(false);
    expect(result.schemes.some((scheme) => scheme.id === surrogate.id)).toBe(true);
  });
});

describe("RR-2 published vectors and rule checks are reported individually", () => {
  test("every RFC 8032 fixture is reproduced by the Ed25519 scheme", () => {
    expect(ED25519_VECTORS.length).toBe(3);
    const result = report({ pqScheme: surrogate });
    expect(result.vectors.map((v) => v.id)).toEqual([
      "rfc8032-test-1-verify", "rfc8032-test-1-sign",
      "rfc8032-test-2-verify", "rfc8032-test-2-sign",
      "rfc8032-test-3-verify", "rfc8032-test-3-sign",
    ]);
    for (const vector of result.vectors) expect(vector.ok).toBe(true);
  });

  test("a broken signature implementation fails the vectors and the run", () => {
    const broken: SignatureScheme = { ...ed25519Scheme(), verify: () => false };
    const result = report({ pqScheme: surrogate, classicalScheme: broken });
    expect(result.verdict).toBe("FAIL");
    // Verification of the published signatures fails; reproducing them by signing still succeeds,
    // which is exactly why the two claims are reported separately.
    for (const vector of result.vectors) {
      if (vector.id.endsWith("-verify")) expect(vector.ok).toBe(false);
      else expect(vector.ok).toBe(true);
    }
  });

  test("a non-deterministic signer fails the reproduction claim while verification still passes", () => {
    const base = ed25519Scheme();
    const noSeed: SignatureScheme = { ...base, fromSeed: undefined };
    const result = report({ pqScheme: surrogate, classicalScheme: noSeed });
    for (const vector of result.vectors) {
      expect(vector.ok).toBe(vector.id.endsWith("-verify"));
    }
    expect(result.verdict).toBe("FAIL");
  });

  test("the envelope rule checks are present and passing", () => {
    const result = report({ pqScheme: surrogate });
    const ids = result.checks.map((check) => check.id);
    for (const id of ["hybrid-verifies", "downgrade-refused", "payload-mismatch-refused", "missing-half-refused", "revoked-key-refused", "unsupported-algorithm-refused"]) {
      expect(ids).toContain(id);
    }
    for (const check of result.checks) expect(check.ok).toBe(true);
  });
});

describe("RR-3 measurements are bounded and comparable", () => {
  test("each supported mode reports a size, a median and a sample count", () => {
    const result = report({ pqScheme: surrogate });
    expect(result.benchmark.length).toBe(3);
    for (const entry of result.benchmark) {
      expect(entry.status).toBe("measured");
      expect(entry.envelopeBytes).toBeGreaterThan(0);
      expect(entry.signMedianMicros).toBeGreaterThan(0);
      expect(entry.verifyMedianMicros).toBeGreaterThan(0);
      expect(entry.samples).toBe(8);
      expect(Number.isFinite(entry.rssEndpointDeltaBytes)).toBe(true);
    }
    const sizes = Object.fromEntries(result.benchmark.map((entry) => [entry.mode, entry.envelopeBytes!]));
    expect(sizes["classical-only"]!).toBeLessThan(sizes["hybrid-required"]!);
    expect(sizes["pq-only"]!).toBeLessThan(sizes["hybrid-required"]!);
    // Persistence is measured as the versioned record that embeds the envelope, never assumed.
    for (const entry of result.benchmark) {
      expect(entry.persistedBytes).toBeGreaterThan(entry.envelopeBytes!);
    }
  });

  test("the median is the middle value, and null when there is nothing to measure", () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  test("the report renders every section, including the limits", () => {
    const report_ = report({ pqScheme: surrogate });
    const text = renderReadiness(report_);
    for (const heading of ["# Post-quantum readiness", "## Algorithm support", "## Published vectors", "## Envelope checks", "## Envelope cost", "## Verdict", "## Limits"]) {
      expect(text).toContain(heading);
    }
    expect(text).toContain(report_.verdict);
    expect(text).toContain("synthetic");
  });
});

describe("RR-4 FIPS 204 parameter sizes match the standard", () => {
  const expected: Record<string, [number, number]> = {
    "ml-dsa-44": [1312, 2420],
    "ml-dsa-65": [1952, 3309],
    "ml-dsa-87": [2592, 4627],
  };
  for (const [name, [rawPublicKey, signature]] of Object.entries(expected)) {
    test(`${name} reports the published raw public key and signature sizes`, () => {
      const scheme = mlDsaScheme(name as MlDsaName);
      expect(scheme.rawPublicKeyBytes).toBe(rawPublicKey);
      expect(scheme.signatureBytes).toBe(signature);
      expect(scheme.publicKeyBytes).toBe(rawPublicKey + 22);
    });
  }
});

describe("RR-5 the ML-DSA seed encoding matches the provider's own output", () => {
  // Reviewers proposed changing `04228020` to `04220420`/`0422 04 20` on the theory that the
  // inner tag must be a plain OCTET STRING. On OpenSSL 3.6.3 that alternative is rejected by the
  // decoder, while the provider's own PKCS#8 export uses `80 20` (context tag [0]). The prefix is
  // therefore checked against the provider, not against a reading of the DER grammar.
  const hasMlDsa = mlDsaScheme("ml-dsa-65").available();

  test.skipIf(!hasMlDsa)("a generated PKCS#8 key carries the pinned seed tail", () => {
    // The adapter's own PKCS#8 export of a provider-generated key: same bytes `generateKeyPairSync`
    // would hand back, without repeating the FIPS 204 narrowing the pinned `@types/node` lacks.
    const der = Buffer.from(mlDsaScheme("ml-dsa-65").generate().privateKey);
    // The tail is located, not assumed at a magic offset: the AlgorithmIdentifier is 18 bytes
    // here (ML-DSA PKCS#8 wraps the seed directly), so this keeps the assertion honest about the
    // provider's framing instead of encoding a second guess about the DER chain.
    const offset = der.indexOf(Buffer.from(ML_DSA_SEED_PKCS8_TAIL, "hex"));
    expect(offset).toBeGreaterThan(0);
    expect(der.subarray(offset, offset + 4).toString("hex")).toBe(ML_DSA_SEED_PKCS8_TAIL);
    // And the adapter reads that encoding back: a seeded pair must be usable for signing.
    const seeded = mlDsaScheme("ml-dsa-65").fromSeed!(new Uint8Array(32).fill(7));
    expect(seeded.publicKey.length).toBe(1974);
    expect(mlDsaScheme("ml-dsa-65").publicKeyBytes).toBe(1974);
  });

  test.skipIf(!hasMlDsa)("the pinned tail is what this provider accepts, and 04220420 is not", () => {
    const { createPrivateKey } = require("node:crypto") as typeof import("node:crypto");
    const scheme = mlDsaScheme("ml-dsa-65");
    expect(() => scheme.fromSeed!(new Uint8Array(32).fill(1))).not.toThrow();
    const head = "3034020100300b0609608648016503040312";
    const seed = Buffer.alloc(32, 1);
    expect(() => createPrivateKey({ key: Buffer.concat([Buffer.from(head + "04220420", "hex"), seed]), type: "pkcs8", format: "der" })).toThrow();
    expect(() => createPrivateKey({ key: Buffer.concat([Buffer.from(head + "04228020", "hex"), seed]), type: "pkcs8", format: "der" })).not.toThrow();
  });

  // Always runs: the published FIPS 204 raw key sizes and the DER framing the adapter reports.
  test("the reported SPKI sizes are the published raw sizes plus the 22-byte header", () => {
    for (const [name, raw] of [["ml-dsa-44", 1312], ["ml-dsa-65", 1952], ["ml-dsa-87", 2592]] as const) {
      expect(mlDsaScheme(name).publicKeyBytes).toBe(raw + 22);
    }
  });
});

describe("RR-1 samples validation", () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    test(`samples=${bad} is rejected`, () => {
      expect(() => runReadiness({ samples: bad })).toThrow(RangeError);
    });
  }
});
