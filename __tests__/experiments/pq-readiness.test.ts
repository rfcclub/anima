import { describe, expect, test } from "bun:test";
import {
  ED25519_VECTORS,
  median,
  renderReadiness,
  runReadiness,
  type ReadinessReport,
} from "../../src/experiments/pq/readiness";
import { ed25519Scheme, ed25519SurrogateScheme, mlDsaScheme, type MlDsaName, type SignatureScheme } from "../../src/experiments/pq/schemes";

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
    for (const entry of result.benchmark) expect(entry.envelopeBytes).toBeNull();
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
    expect(result.vectors.map((v) => v.id)).toEqual(["rfc8032-test-1", "rfc8032-test-2", "rfc8032-test-3"]);
    for (const vector of result.vectors) expect(vector.ok).toBe(true);
  });

  test("a broken signature implementation fails the vectors and the run", () => {
    const broken: SignatureScheme = { ...ed25519Scheme(), verify: () => false };
    const result = report({ pqScheme: surrogate, classicalScheme: broken });
    expect(result.verdict).toBe("FAIL");
    for (const vector of result.vectors) if (vector.id.startsWith("rfc8032")) expect(vector.ok).toBe(false);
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
      expect(entry.envelopeBytes).toBeGreaterThan(0);
      expect(entry.signMedianMicros).toBeGreaterThan(0);
      expect(entry.verifyMedianMicros).toBeGreaterThan(0);
      expect(entry.samples).toBe(8);
      expect(entry.rssDeltaBytes).toBeGreaterThanOrEqual(0);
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
