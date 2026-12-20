/**
 * Post-quantum readiness harness (anima #771).
 *
 * Judges one runtime: does it offer FIPS 204 ML-DSA through a maintained implementation, do the
 * published test vectors the experiment can reproduce still reproduce, does the envelope enforce
 * its rules, and what do classical-only, pq-only and hybrid cost in bytes and time.
 *
 * Two rules shape this module:
 *
 * - **Each mode is judged on the schemes it actually needs.** A runtime without ML-DSA can still
 *   answer the classical half of the question, so `classical-only` is measured and reported
 *   there; only `pq-only` and `hybrid-required` are unavailable. The overall verdict stays
 *   INCONCLUSIVE while the PQ leg is absent, because the PQ question itself is unanswered.
 * - **A capability probe is not a measurement.** `available()` generates a key, so the probes run
 *   once before any loop and the adapters memoize them (`schemes.ts`). The envelope timings below
 *   are the full public API (build+sign, parse+verify) with no key generation inside.
 *
 * The harness is offline and self-contained: synthetic keys, no network, no credentials, no
 * filesystem or environment access at all. Nothing in the ANIMA runtime imports this module.
 */

import { arch, cpus, platform, release, totalmem } from "node:os";

import {
  buildEnvelope,
  inspectEnvelope,
  type EnvelopeMode,
  type EnvelopePolicy,
  type TrustedKey,
} from "./envelope";
import {
  ML_DSA_NAMES,
  ed25519Scheme,
  isPlatformScheme,
  mlDsaScheme,
  type SchemeKeyPair,
  type SignatureScheme,
} from "./schemes";

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";

/** `unavailable` means the runtime lacks a scheme the mode needs; `failed` means it ran and broke. */
export type ModeStatus = "measured" | "unavailable" | "failed";

export interface RuntimeFacts {
  readonly runtime: string;
  readonly runtimeVersion: string;
  readonly platform: string;
  readonly platformRelease: string;
  readonly arch: string;
  readonly cpuModel: string;
  readonly cpuCount: number;
  readonly totalMemoryBytes: number;
  readonly cryptoProvider: string;
  readonly opensslVersion: string | null;
}

export interface CheckResult {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ModeMeasurement {
  readonly mode: EnvelopeMode;
  readonly status: ModeStatus;
  /** Schemes this mode needs that this runtime cannot perform; empty when it was measured. */
  readonly missingSchemes: readonly string[];
  readonly envelopeBytes: number | null;
  readonly signMedianMicros: number | null;
  readonly verifyMedianMicros: number | null;
  readonly samples: number;
  /**
   * Process RSS after the loop minus before it: an endpoint delta, not a peak and not an upper
   * bound. A fresh process is needed to measure a real peak.
   */
  readonly rssEndpointDeltaBytes: number;
  /**
   * Bytes needed to persist one envelope as a stored record (the canonical bytes plus a base64
   * copy), so a store's cost is measured rather than implied. Not a database page layout.
   */
  readonly persistedBytes: number | null;
  readonly note: string;
}

export interface BenchmarkSample {
  readonly label: string;
  readonly keyBytes: number;
  readonly signatureBytes: number;
  readonly signMicros: number;
  readonly verifyMicros: number;
}

export interface ReadinessReport {
  readonly runtime: RuntimeFacts;
  readonly schemes: ReadonlyArray<{
    id: string;
    role: string;
    available: boolean;
    spkiPublicKeyBytes: number;
    rawPublicKeyBytes: number;
    signatureBytes: number;
  }>;
  readonly vectors: readonly CheckResult[];
  readonly checks: readonly CheckResult[];
  /** Facts about the runtime (what it offers), never scored as pass or fail. */
  readonly availability: readonly CheckResult[];
  /** One row per mode, measured or not, so an unavailable mode is visible rather than omitted. */
  readonly benchmark: readonly ModeMeasurement[];
  readonly samples: readonly BenchmarkSample[];
  readonly verdict: Verdict;
  readonly reasons: readonly string[];
  readonly limits: readonly string[];
}

/** RFC 8032 §7.1 TEST 1–3: the seed, the derived public key, the message and the signature. */
export const ED25519_VECTORS: ReadonlyArray<{ seed: string; publicKey: string; message: string; signature: string }> = [
  {
    seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    publicKey: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    message: "",
    signature:
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    publicKey: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    message: "72",
    signature:
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
  {
    seed: "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
    publicKey: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
    message: "af82",
    signature:
      "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  },
];

/** RFC 8410 SPKI prefix for an Ed25519 public key: lets a vector key be used without a seed. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function runtimeFacts(): RuntimeFacts {
  const versions = process.versions as unknown as Record<string, string | undefined>;
  const isBun = typeof versions.bun === "string";
  const cpu = cpus()[0];
  return {
    runtime: isBun ? "bun" : "node",
    runtimeVersion: isBun ? versions.bun! : versions.node!,
    platform: platform(),
    platformRelease: release(),
    arch: arch(),
    // The CPU model identifies ordinary hardware here; it is not account or host information.
    cpuModel: (cpu?.model ?? "unknown").trim(),
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    cryptoProvider: isBun ? "BoringSSL (bundled)" : "OpenSSL (system or bundled)",
    opensslVersion: isBun ? null : (versions.openssl ?? null),
  };
}

const micros = (started: number): number => (performance.now() - started) * 1000;

/** Median of a sample, computed only when there is one. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function seedOf(label: string): Uint8Array {
  // Synthetic, deterministic and public: SHA-256 class labels are unnecessary here, the values
  // only have to be distinct and reproducible across runs.
  const bytes = new Uint8Array(32);
  for (let index = 0; index < label.length; index += 1) bytes[index % 32] ^= label.charCodeAt(index);
  bytes[31] ^= 0x5a;
  bytes[0] ^= 0x01;
  return bytes;
}

function keyPairFor(scheme: SignatureScheme, label: string): SchemeKeyPair {
  return scheme.fromSeed ? scheme.fromSeed(seedOf(label)) : scheme.generate();
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * Every check runs through here, so a provider or fixture error becomes a reported failure with
 * its message instead of an exception that aborts the report: `run` returns null on success or
 * the reason it failed.
 */
function check(id: string, passDetail: string, run: () => string | null): CheckResult {
  try {
    const problem = run();
    return problem === null ? { id, ok: true, detail: passDetail } : { id, ok: false, detail: problem };
  } catch (error) {
    return { id, ok: false, detail: `threw: ${(error as Error).message}` };
  }
}

export interface HarnessOptions {
  /** Iterations per measured loop; the default keeps a run under a few seconds. */
  readonly samples?: number;
  /** Supplied only by tests that need a scheme the runtime lacks. */
  readonly pqScheme?: SignatureScheme | null;
  readonly classicalScheme?: SignatureScheme;
}

/**
 * Run every check and every measurement. Pure apart from CPU time: no I/O, no network, no clock
 * trust beyond elapsed measurement.
 */
export function runReadiness(options: HarnessOptions = {}): ReadinessReport {
  const samples = options.samples ?? 64;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new RangeError(`samples must be a positive integer, got ${String(samples)}`);
  }
  const classical = options.classicalScheme ?? ed25519Scheme();
  const pq = options.pqScheme !== undefined ? options.pqScheme : mlDsaScheme("ml-dsa-65");
  const facts = runtimeFacts();
  const vectors: CheckResult[] = [];
  const checks: CheckResult[] = [];
  const benchmark: ModeMeasurement[] = [];
  const measured: BenchmarkSample[] = [];

  // Capability probes happen here, once, before every timing loop: `available()` generates a key
  // on the platform adapters and memoizes the answer, so nothing below pays for the question.
  const classicalAvailable = classical.available();
  const pqAvailable = pq !== null && pq.available();
  const pqLabel = pq?.id ?? "ml-dsa-65";

  const schemes = [
    { id: classical.id, role: classical.role, available: classicalAvailable, ...sizesOf(classical) },
    ...(pq ? [{ id: pq.id, role: pq.role, available: pqAvailable, ...sizesOf(pq) }] : []),
  ];
  // Availability is a fact about the runtime, recorded but never scored: no runtime fails a
  // check for lacking an algorithm, it simply cannot answer that part of the question.
  const availability: CheckResult[] = [
    {
      id: "classical-available",
      ok: classicalAvailable,
      detail: `${classical.id} ${classicalAvailable ? "is" : "is not"} available on ${facts.runtime} ${facts.runtimeVersion}`,
    },
    {
      id: "pq-available",
      ok: pqAvailable,
      detail: pqAvailable
        ? `${pqLabel} is available on ${facts.runtime} ${facts.runtimeVersion}`
        : `${pqLabel} is NOT available on ${facts.runtime} ${facts.runtimeVersion}; the pq-only and hybrid modes cannot be measured`,
    },
  ];

  // RFC 8032 §7.1, two different claims per vector: the published signature verifies under the
  // published public key (verification only), and signing the published seed reproduces the
  // published public key and signature bytes exactly (reproduction). They can fail independently
  // — a deterministic-signature bug reproduces nothing yet still verifies — so they are reported
  // separately rather than folded into one "vectors pass" flag.
  for (const [index, vector] of ED25519_VECTORS.entries()) {
    const label = `rfc8032-test-${index + 1}`;
    const message = Buffer.from(vector.message, "hex");
    const signature = Buffer.from(vector.signature, "hex");
    const rawPrefix = ED25519_SPKI_PREFIX.toString("hex");
    vectors.push(
      check(`${label}-verify`, "the published signature verifies under the published public key", () => {
        const publicKey = new Uint8Array(Buffer.concat([Buffer.from(rawPrefix, "hex"), Buffer.from(vector.publicKey, "hex")]));
        return classical.verify(publicKey, message, signature) ? null : "the published signature does not verify";
      }),
    );
    vectors.push(
      check(`${label}-sign`, "signing the published seed reproduces the vector's public key and signature bytes", () => {
        if (!classical.fromSeed) return `${classical.id} has no seed encoding, so signing cannot be reproduced`;
        const keys = classical.fromSeed(Buffer.from(vector.seed, "hex"));
        const derived = Buffer.from(keys.publicKey).subarray(-32).toString("hex");
        if (derived !== vector.publicKey) return `derived public key ${derived} differs from the vector`;
        const produced = Buffer.from(classical.sign(keys.privateKey, message)).toString("hex");
        return produced === vector.signature ? null : `produced signature ${produced} differs from the vector`;
      }),
    );
  }

  // A scheme the runtime cannot perform must be refused, never silently skipped.
  if (pq && pq.available()) checks.push(pqUnavailableRefused(pq, classical));

  const payload = utf8('{"brief":"post-quantum readiness","items":[]}\n');
  const context = { domain: "anima-artifact-signature/v1", artifactId: "brief-2026-01" };
  const policy: EnvelopePolicy = {
    mode: "hybrid-required", classicalAlg: classical.id, pqAlg: pq?.id ?? "ml-dsa-65", policyEpoch: 1, maxEnvelopeBytes: 64 * 1024,
  };

  // Fixture keys are derived once, here, outside every timing loop, and a derivation failure is a
  // reported check rather than an exception.
  let keyProblem: string | null = null;
  let classicalKeys: SchemeKeyPair | null = null;
  let pqKeys: SchemeKeyPair | null = null;
  try {
    classicalKeys = classicalAvailable ? keyPairFor(classical, "classical-key") : null;
    pqKeys = pqAvailable && pq ? keyPairFor(pq, "pq-key") : null;
  } catch (error) {
    keyProblem = `key derivation failed: ${(error as Error).message}`;
  }
  checks.push({
    id: "fixture-keys",
    ok: keyProblem === null,
    detail: keyProblem ?? "synthetic fixture keys derived once, outside every timing loop",
  });

  const policyFor = (mode: EnvelopeMode): EnvelopePolicy => ({ ...policy, mode });
  const trusted: TrustedKey[] = [];
  if (classicalKeys) {
    trusted.push({ keyId: "classical-2026", alg: classical.id, role: "classical", publicKey: classicalKeys.publicKey, revoked: false });
  }
  if (pqKeys && pq) {
    trusted.push({ keyId: "pq-2026", alg: pq.id, role: "post-quantum", publicKey: pqKeys.publicKey, revoked: false });
  }
  const schemeMap: Record<string, SignatureScheme> = { [classical.id]: classical };
  if (pq) schemeMap[pq.id] = pq;

  /** Envelope build for one mode, or the reason it cannot be built on this runtime. */
  const signFor = (mode: EnvelopeMode): string => {
    const needsClassical = mode !== "pq-only", needsPq = mode !== "classical-only";
    if (needsClassical && !classicalKeys) throw new Error("classical key material is unavailable");
    if (needsPq && (!pqKeys || !pq)) throw new Error("PQ key material is unavailable");
    return buildEnvelope({
      context, payload, policy: policyFor(mode),
      classical: needsClassical ? { scheme: classical, keyId: "classical-2026", privateKey: classicalKeys!.privateKey } : undefined,
      pq: needsPq ? { scheme: pq!, keyId: "pq-2026", privateKey: pqKeys!.privateKey } : undefined,
    });
  };
  const inspectFor = (encoded: unknown, mode: EnvelopeMode = "hybrid-required", keys: readonly TrustedKey[] = trusted) =>
    inspectEnvelope({ encoded, payload, context, policy: policyFor(mode), trustedKeys: keys, schemes: schemeMap });

  const bothAvailable = classicalAvailable && pqAvailable && pq !== null && classicalKeys !== null && pqKeys !== null;

  if (bothAvailable) {
    checks.push(
      check("hybrid-verifies", "both halves verify over the same bound payload and context", () => {
        const hybrid = signFor("hybrid-required");
        const result = inspectFor(hybrid);
        return result.kind === "verified" ? null : `refused: ${result.reason}`;
      }),
      check("downgrade-refused", "a classical-only envelope is refused under hybrid-required and under pq-only", () => {
        const classicalOnly = signFor("classical-only");
        const underHybrid = inspectFor(classicalOnly);
        const underPqOnly = inspectFor(classicalOnly, "pq-only");
        return underHybrid.kind === "refused" && underPqOnly.kind === "refused"
          ? null
          : `hybrid-required: ${underHybrid.kind}, pq-only: ${underPqOnly.kind}`;
      }),
      check("payload-mismatch-refused", "a re-hashed payload is refused", () => {
        const tampered = JSON.parse(signFor("hybrid-required")) as Record<string, unknown>;
        tampered.payloadSha256 = "0".repeat(64);
        const result = inspectFor(JSON.stringify(tampered));
        return result.kind === "refused" ? null : `accepted a re-hashed payload (${result.kind})`;
      }),
      check("missing-half-refused", "a hybrid envelope with a half removed is refused", () => {
        const halfRemoved = JSON.parse(signFor("hybrid-required")) as Record<string, unknown>;
        delete halfRemoved.pq;
        const result = inspectFor(JSON.stringify(halfRemoved));
        return result.kind === "refused" ? null : `accepted an envelope without its PQ half (${result.kind})`;
      }),
      check("revoked-key-refused", "a revoked PQ key is refused", () => {
        const revoked = trusted.map((key) => (key.role === "post-quantum" ? { ...key, revoked: true } : key));
        const result = inspectFor(signFor("hybrid-required"), "hybrid-required", revoked);
        return result.kind === "refused" ? null : `accepted a revoked PQ key (${result.kind})`;
      }),
    );
  }

  // One row per mode. Only the schemes that mode needs are required, so a runtime without ML-DSA
  // still measures classical-only instead of reporting "nothing measured" for everything.
  const missingSchemesFor = (mode: EnvelopeMode): string[] => {
    const missing: string[] = [];
    if (mode !== "pq-only" && !classicalAvailable) missing.push(classical.id);
    if (mode !== "classical-only" && !pqAvailable) missing.push(pqLabel);
    if (keyProblem !== null) missing.push("fixture keys");
    return missing;
  };

  for (const mode of ["classical-only", "pq-only", "hybrid-required"] as const) {
    const missing = missingSchemesFor(mode);
    if (missing.length > 0) {
      benchmark.push({
        mode,
        status: "unavailable",
        missingSchemes: missing,
        envelopeBytes: null,
        signMedianMicros: null,
        verifyMedianMicros: null,
        samples: 0,
        rssEndpointDeltaBytes: 0,
        persistedBytes: null,
        note: `${missing.join(" and ")} unavailable on this runtime; the ${mode} row cannot be measured`,
      });
      continue;
    }

    // A broken scheme must surface as a failed row and a failed check, not as a thrown run.
    const before = process.memoryUsage().rss;
    const signTimes: number[] = [];
    const verifyTimes: number[] = [];
    let problem: string | null = null;
    let envelopeBytes: number | null = null;
    let persistedBytes: number | null = null;
    try {
      const built = signFor(mode);
      envelopeBytes = utf8(built).length;
      persistedBytes = persistedSize(signFor, mode);
      for (let index = 0; index < samples; index += 1) {
        const startSign = performance.now();
        const one = signFor(mode);
        signTimes.push(micros(startSign));
        const startVerify = performance.now();
        const result = inspectFor(one, mode);
        verifyTimes.push(micros(startVerify));
        if (result.kind !== "verified") {
          problem = `a freshly signed ${mode} envelope was refused (${result.reason}) under its own policy`;
          break;
        }
      }
    } catch (error) {
      problem = `threw: ${(error as Error).message}`;
    }
    const rssEndpointDeltaBytes = process.memoryUsage().rss - before;

    checks.push({
      id: `self-verification-${mode}`,
      ok: problem === null,
      detail: problem ?? `a freshly signed ${mode} envelope verifies under its own policy`,
    });
    benchmark.push({
      mode,
      status: problem === null ? "measured" : "failed",
      missingSchemes: [],
      envelopeBytes: problem === null ? envelopeBytes : null,
      signMedianMicros: problem === null ? median(signTimes) : null,
      verifyMedianMicros: problem === null ? median(verifyTimes) : null,
      samples: problem === null ? signTimes.length : 0,
      rssEndpointDeltaBytes,
      persistedBytes: problem === null ? persistedBytes : null,
      note: problem === null
        ? "median per operation of the full envelope API (build+sign, parse+verify); availability is probed once before the loop and memoized, so no key generation is timed. RSS is an endpoint delta (after minus before), not a peak."
        : `the ${mode} measurement failed: ${problem}`,
    });
  }

  // Primitive cost, measured on fixed key material: the crypto alone, without the envelope.
  for (const scheme of [classical, ...(pq && pqAvailable ? [pq] : [])]) {
    if (!scheme.available()) continue;
    checks.push(
      check(`primitive-self-verification-${scheme.id}`, `${scheme.id} verifies its own signature over a sample message`, () => {
        const keys = keyPairFor(scheme, `sample-${scheme.id}`);
        const message = utf8("anima-pq-readiness-sample");
        const signTimes: number[] = [];
        const verifyTimes: number[] = [];
        const signature = scheme.sign(keys.privateKey, message);
        if (signature.length !== scheme.signatureBytes) {
          return `${scheme.id} produced ${signature.length} signature bytes, expected ${scheme.signatureBytes}`;
        }
        for (let index = 0; index < samples; index += 1) {
          const startSign = performance.now();
          const produced = scheme.sign(keys.privateKey, message);
          signTimes.push(micros(startSign));
          const startVerify = performance.now();
          if (!scheme.verify(keys.publicKey, message, produced)) return `${scheme.id} does not verify its own signature`;
          verifyTimes.push(micros(startVerify));
        }
        measured.push({
          label: scheme.id,
          keyBytes: keys.publicKey.length,
          signatureBytes: signature.length,
          signMicros: median(signTimes)!,
          verifyMicros: median(verifyTimes)!,
        });
        return null;
      }),
    );
  }

  // The verdict requires *completed* standard checks, never a label: the PQ leg must be the
  // platform adapter (not a test double) for a FIPS 204 parameter set, and every check the run
  // depends on must be present and passing. An absent PQ leg stays INCONCLUSIVE.
  const requiredCheckIds = [
    "fixture-keys",
    "unsupported-algorithm-refused",
    "hybrid-verifies",
    "downgrade-refused",
    "payload-mismatch-refused",
    "missing-half-refused",
    "revoked-key-refused",
    "self-verification-classical-only",
    "self-verification-pq-only",
    "self-verification-hybrid-required",
    `primitive-self-verification-${classical.id}`,
    ...(pq ? [`primitive-self-verification-${pq.id}`] : []),
  ];
  const requiredVectorIds = ED25519_VECTORS.flatMap((_, index) => [`rfc8032-test-${index + 1}-verify`, `rfc8032-test-${index + 1}-sign`]);
  const byId = new Map(checks.map((entry) => [entry.id, entry]));
  const missingChecks = requiredCheckIds.filter((id) => byId.get(id)?.ok !== true);
  const missingVectors = requiredVectorIds.filter((id) => vectors.find((vector) => vector.id === id)?.ok !== true);
  const failed = [...checks, ...vectors].filter((entry) => !entry.ok);
  const pqIsPlatform = pq !== null && isPlatformScheme(pq);
  const pqIsStandard = pqIsPlatform && pq !== null && ML_DSA_NAMES.has(pq.id);
  const hybrid = benchmark.find((row) => row.mode === "hybrid-required");

  const verdict: Verdict =
    failed.length > 0
      ? "FAIL"
      : pqAvailable && pqIsStandard && missingChecks.length === 0 && missingVectors.length === 0 && hybrid?.status === "measured"
        ? "PASS"
        : "INCONCLUSIVE";

  const reasons: string[] = [];
  if (!pqAvailable) {
    reasons.push(`${pqLabel} unavailable on ${facts.runtime} ${facts.runtimeVersion}; pq-only and hybrid-required cannot be measured here`);
  } else if (!pqIsStandard) {
    reasons.push(
      pqIsPlatform
        ? `the PQ leg ${pq?.id ?? "unknown"} is not a FIPS 204 parameter set; this is a mechanics result only`
        : `the PQ leg was exercised with a stand-in (${pq?.id ?? "unknown"}), not the platform provider; this is a mechanics result only`,
    );
  }
  for (const check_ of failed) reasons.push(`${check_.id}: ${check_.detail}`);
  for (const id of missingChecks) if (!failed.some((entry) => entry.id === id)) reasons.push(`${id}: not completed on this runtime`);
  for (const id of missingVectors) if (!failed.some((entry) => entry.id === id)) reasons.push(`${id}: not completed on this runtime`);
  const measuredModes = benchmark.filter((row) => row.status === "measured").map((row) => row.mode);
  if (measuredModes.length > 0) reasons.push(`measured modes: ${measuredModes.join(", ")}`);
  const unavailableModes = benchmark.filter((row) => row.status !== "measured");
  for (const row of unavailableModes) if (row.missingSchemes.length > 0) reasons.push(`${row.mode}: ${row.note}`);
  if (reasons.length === 0) reasons.push("every required check and every reproduced vector passed on this runtime");

  return {
    runtime: facts, schemes, vectors, checks, availability, benchmark, samples: measured, verdict, reasons,
    limits: [
      "Fixtures are synthetic; no production key, credential or artifact is used.",
      "ML-DSA known-answer vectors (NIST ACVP) are not bundled offline: the PQ leg is checked by size against FIPS 204 Table 2 and by a sign/verify round trip, not against a published ML-DSA vector.",
      "Timings measure this machine only; they are not a cross-platform comparison.",
      "Envelope timings are the full public API per operation; key generation is outside the loop, but DER re-parsing of the same key material is inside it, as a real verifier would pay it.",
      "RSS is reported as an endpoint delta (after the loop minus before it), not a peak; measuring a peak needs a fresh process per mode.",
      "Envelope sizes are the canonical JSON bytes, not a wire encoding.",
      "A verified envelope proves two keys signed the same bytes, never that the signers are authorised.",
    ],
  };
}

function sizesOf(scheme: SignatureScheme) {
  let keys: SchemeKeyPair | null = null;
  try {
    keys = scheme.available() ? (scheme.fromSeed ? scheme.fromSeed(seedOf(`sizes-${scheme.id}`)) : scheme.generate()) : null;
  } catch {
    keys = null;
  }
  return {
    spkiPublicKeyBytes: keys?.publicKey.length ?? scheme.publicKeyBytes,
    rawPublicKeyBytes: scheme.rawPublicKeyBytes ?? scheme.publicKeyBytes,
    signatureBytes: scheme.signatureBytes,
  };
}

/**
 * A scheme that reports itself unavailable must be refused, not silently treated as absent. The
 * probe signs with one classical key and trusts that same key, so the only reason left for a
 * refusal is the unavailable PQ scheme under test.
 */
function pqUnavailableRefused(pq: SignatureScheme, classical: SignatureScheme): CheckResult {
  return check("unsupported-algorithm-refused", "a scheme the runtime cannot perform is refused, never skipped", () => {
    const unavailable: SignatureScheme = { ...pq, available: () => false };
    const pqKeys = pq.available() ? keyPairFor(pq, "refusal-pq") : null;
    if (!pqKeys) return "PQ key material could not be generated, so the refusal path was not probed";
    const classicalKeys = keyPairFor(classical, "refusal-classical");
    const payload = utf8("{}\n");
    const context = { domain: "anima-artifact-signature/v1", artifactId: "refusal-probe" };
    const policy: EnvelopePolicy = {
      mode: "hybrid-required", classicalAlg: classical.id, pqAlg: unavailable.id, policyEpoch: 1, maxEnvelopeBytes: 64 * 1024,
    };
    const encoded = buildEnvelope({
      context, payload, policy,
      classical: { scheme: classical, keyId: "classical-probe", privateKey: classicalKeys.privateKey },
      pq: { scheme: pq, keyId: "pq-probe", privateKey: pqKeys.privateKey },
    });
    const result = inspectEnvelope({
      encoded, payload, context, policy,
      trustedKeys: [
        { keyId: "classical-probe", alg: classical.id, role: "classical", publicKey: classicalKeys.publicKey, revoked: false },
        { keyId: "pq-probe", alg: pq.id, role: "post-quantum", publicKey: pqKeys.publicKey, revoked: false },
      ],
      schemes: { [classical.id]: classical, [pq.id]: unavailable },
    });
    if (result.kind === "refused" && result.reason === "unsupported_algorithm") return null;
    return result.kind === "refused"
      ? `refused for the wrong reason: ${result.reason}`
      : "an unavailable scheme was accepted";
  });
}

/**
 * The persisted record: the envelope embedded in a versioned record, exactly as a store would
 * hold it. Persistence is measured, not implemented: this records the bytes, it does not write
 * a file, so a run leaves nothing behind.
 */
function persistedSize(sign: (mode: EnvelopeMode) => string, mode: EnvelopeMode): number {
  return utf8(JSON.stringify({ v: "anima-pq-record/v1", mode, envelope: sign(mode) })).length;
}

/** Markdown for the evidence record; deterministic for a given report. */
export function renderReadiness(report: ReadinessReport): string {
  const lines: string[] = [];
  lines.push(`# Post-quantum readiness: ${report.verdict}`, "");
  lines.push(`- Runtime: ${report.runtime.runtime} ${report.runtime.runtimeVersion} on ${report.runtime.platform} ${report.runtime.platformRelease} (${report.runtime.arch})`);
  lines.push(`- CPU: ${report.runtime.cpuModel} x${report.runtime.cpuCount}, ${Math.round(report.runtime.totalMemoryBytes / 2 ** 30)} GiB`);
  lines.push(`- Crypto provider: ${report.runtime.cryptoProvider}${report.runtime.opensslVersion ? ` ${report.runtime.opensslVersion}` : ""}`, "");
  lines.push("## Algorithm support", "", "| algorithm | role | available | SPKI public key (B) | raw public key (B) | signature (B) |", "|---|---|---|---|---|---|");
  for (const scheme of report.schemes) {
    lines.push(`| ${scheme.id} | ${scheme.role} | ${scheme.available ? "yes" : "no"} | ${scheme.spkiPublicKeyBytes} | ${scheme.rawPublicKeyBytes} | ${scheme.signatureBytes} |`);
  }
  lines.push("", "## Published vectors", "", "| vector | result | detail |", "|---|---|---|");
  for (const vector of report.vectors) lines.push(`| ${vector.id} | ${vector.ok ? "PASS" : "FAIL"} | ${vector.detail} |`);
  lines.push("", "## Runtime availability", "", "| fact | available | detail |", "|---|---|---|");
  for (const fact of report.availability) lines.push(`| ${fact.id} | ${fact.ok ? "yes" : "no"} | ${fact.detail} |`);
  lines.push("", "## Envelope checks", "", "| check | result | detail |", "|---|---|---|");
  for (const check_ of report.checks) lines.push(`| ${check_.id} | ${check_.ok ? "PASS" : "FAIL"} | ${check_.detail} |`);
  lines.push(
    "",
    "## Envelope cost",
    "",
    "| mode | status | envelope (B) | persisted record (B) | sign median (us) | verify median (us) | samples | RSS endpoint delta (KiB) |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const entry of report.benchmark) {
    const missing = entry.missingSchemes.length > 0 ? ` (missing: ${entry.missingSchemes.join(", ")})` : "";
    lines.push(`| ${entry.mode} | ${entry.status}${missing} | ${entry.envelopeBytes ?? "-"} | ${entry.persistedBytes ?? "-"} | ${entry.signMedianMicros?.toFixed(1) ?? "-"} | ${entry.verifyMedianMicros?.toFixed(1) ?? "-"} | ${entry.samples} | ${Math.round(entry.rssEndpointDeltaBytes / 1024)} |`);
  }
  if (report.samples.length > 0) {
    lines.push("", "## Primitive cost", "", "| algorithm | public key (B) | signature (B) | sign median (us) | verify median (us) |", "|---|---|---|---|---|");
    for (const sample of report.samples) {
      lines.push(`| ${sample.label} | ${sample.keyBytes} | ${sample.signatureBytes} | ${sample.signMicros.toFixed(1)} | ${sample.verifyMicros.toFixed(1)} |`);
    }
  }
  lines.push("", "## Verdict", "", `**${report.verdict}**`, "");
  for (const reason of report.reasons) lines.push(`- ${reason}`);
  lines.push("", "## Limits", "");
  for (const limit of report.limits) lines.push(`- ${limit}`);
  return lines.join("\n") + "\n";
}
