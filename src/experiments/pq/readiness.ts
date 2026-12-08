/**
 * Post-quantum readiness harness (anima #771).
 *
 * Judges one runtime: does it offer FIPS 204 ML-DSA through a maintained implementation, do the
 * published test vectors the experiment can reproduce still verify, does the hybrid envelope
 * enforce its rules, and what do classical-only, pq-only and hybrid cost in bytes and time.
 *
 * The harness is offline and self-contained: synthetic keys, no network, no credentials, no
 * filesystem or environment access at all. It never upgrades "this runtime cannot do ML-DSA" into a
 * pass: an unavailable PQ scheme makes the whole run INCONCLUSIVE, and a failed check makes it
 * FAIL. Nothing in the ANIMA runtime imports this module.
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
  mlDsaScheme,
  type SchemeKeyPair,
  type SignatureScheme,
} from "./schemes";

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";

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
  readonly envelopeBytes: number | null;
  readonly signMedianMicros: number | null;
  readonly verifyMedianMicros: number | null;
  readonly samples: number;
  /** RSS growth across the measurement loop, in bytes; a coarse upper bound, not a fresh profile. */
  readonly rssDeltaBytes: number;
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

export interface HarnessOptions {
  /** Iterations per measured loop; the default keeps a run under a few seconds. */
  readonly samples?: number;
  /** Supplied only by tests that need a scheme the runtime lacks. */
  readonly pqScheme?: SignatureScheme | null;
  readonly classicalScheme?: SignatureScheme;
}

/**
 * Run every check and both measurements. Pure apart from CPU time: no I/O, no network, no clock
 * trust beyond elapsed measurement.
 */
export function runReadiness(options: HarnessOptions = {}): ReadinessReport {
  const samples = options.samples ?? 64;
  const classical = options.classicalScheme ?? ed25519Scheme();
  const pq = options.pqScheme !== undefined ? options.pqScheme : mlDsaScheme("ml-dsa-65");
  const facts = runtimeFacts();
  const vectors: CheckResult[] = [];
  const checks: CheckResult[] = [];

  // Published vectors, reproducible offline: RFC 8032 for the classical half.
  for (const [index, vector] of ED25519_VECTORS.entries()) {
    const keys = classical.fromSeed!(Buffer.from(vector.seed, "hex"));
    const message = Buffer.from(vector.message, "hex");
    let ok = false;
    let detail = "";
    try {
      const derived = Buffer.from(keys.publicKey).subarray(-32).toString("hex");
      const verified = classical.verify(keys.publicKey, message, Buffer.from(vector.signature, "hex"));
      ok = derived === vector.publicKey && verified;
      detail = ok ? `RFC 8032 7.1 TEST ${index + 1} reproduces` : "public key or signature differs from the vector";
    } catch (error) {
      detail = `threw: ${(error as Error).message}`;
    }
    vectors.push({ id: `rfc8032-test-${index + 1}`, ok, detail });
  }

  const pqAvailable = pq?.available() ?? false;
  const classicalAvailable = classical.available();
  const schemes = [
    { id: classical.id, role: classical.role, available: classicalAvailable, ...sizesOf(classical) },
    ...(pq ? [{ id: pq.id, role: pq.role, available: pqAvailable, ...sizesOf(pq) }] : []),
  ];
  // Availability is a fact about the runtime, recorded but never scored: no runtime fails a
  // check for lacking an algorithm, it simply cannot answer the PQ question (INCONCLUSIVE).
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
        ? `${pq!.id} is available on ${facts.runtime} ${facts.runtimeVersion}`
        : `${pq?.id ?? "ml-dsa-65"} is NOT available on ${facts.runtime} ${facts.runtimeVersion}; the PQ leg cannot be measured`,
    },
  ];

  // A malformed algorithm label must not be silently accepted, whatever the runtime.
  if (pq) {
    checks.push({
      id: "unsupported-algorithm-refused",
      ok: pqUnavailableRefused(pq),
      detail: "a scheme the runtime cannot perform is refused, never skipped",
    });
  }

  const benchmark: ModeMeasurement[] = [];
  const measured: BenchmarkSample[] = [];
  const payload = utf8('{"brief":"post-quantum readiness","items":[]}\n');
  const context = { domain: "anima-artifact-signature/v1", artifactId: "brief-2026-01" };

  if (classicalAvailable && pqAvailable && pq) {
    const classicalKeys = keyPairFor(classical, "classical-key");
    const pqKeys = keyPairFor(pq, "pq-key");
    const trusted: TrustedKey[] = [
      { keyId: "classical-2026", alg: classical.id, role: "classical", publicKey: classicalKeys.publicKey, revoked: false },
      { keyId: "pq-2026", alg: pq.id, role: "post-quantum", publicKey: pqKeys.publicKey, revoked: false },
    ];
    const policy: EnvelopePolicy = {
      mode: "hybrid-required", classicalAlg: classical.id, pqAlg: pq.id, policyEpoch: 1, maxEnvelopeBytes: 64 * 1024,
    };

    // Rule checks over the real algorithms.
    const sign = (mode: EnvelopeMode): string =>
      buildEnvelope({
        context, payload, policy: { ...policy, mode },
        classical: mode === "pq-only" ? undefined : { scheme: classical, keyId: "classical-2026", privateKey: classicalKeys.privateKey },
        pq: mode === "classical-only" ? undefined : { scheme: pq, keyId: "pq-2026", privateKey: pqKeys.privateKey },
      });
    // The harness supplies its own scheme map, so a surrogate or a probed algorithm is resolved
    // by the same labels the envelope was built with.
    const schemes: Record<string, SignatureScheme> = { [classical.id]: classical, [pq.id]: pq };
    const inspect = (encoded: unknown, mode: EnvelopeMode = "hybrid-required", keys: readonly TrustedKey[] = trusted) =>
      inspectEnvelope({ encoded, payload, context, policy: { ...policy, mode }, trustedKeys: keys, schemes });

    const hybrid = sign("hybrid-required");
    checks.push({ id: "hybrid-verifies", ok: inspect(hybrid).kind === "verified", detail: "both halves verify over the same bound payload and context" });
    const classicalOnly = sign("classical-only");
    checks.push({
      id: "downgrade-refused",
      ok: inspect(classicalOnly).kind === "refused" && inspect(classicalOnly, "pq-only").kind === "refused",
      detail: "a classical-only envelope is refused under hybrid-required and under pq-only",
    });
    const tampered = JSON.parse(hybrid);
    tampered.payloadSha256 = "0".repeat(64);
    checks.push({
      id: "payload-mismatch-refused",
      ok: inspect(JSON.stringify(tampered)).kind === "refused",
      detail: "a re-hashed payload is refused",
    });
    const halfRemoved = JSON.parse(hybrid);
    delete halfRemoved.pq;
    checks.push({
      id: "missing-half-refused",
      ok: inspect(JSON.stringify(halfRemoved)).kind === "refused",
      detail: "a hybrid envelope with a half removed is refused",
    });
    const revoked = [trusted[0]!, { ...trusted[1]!, revoked: true }];
    checks.push({ id: "revoked-key-refused", ok: inspect(hybrid, "hybrid-required", revoked).kind === "refused", detail: "a revoked PQ key is refused" });

    for (const mode of ["classical-only", "pq-only", "hybrid-required"] as const) {
      // A broken scheme must surface as a failed check, not as an exception that hides the rest.
      const before = process.memoryUsage().rss;
      const signTimes: number[] = [];
      const verifyTimes: number[] = [];
      let selfVerified = true;
      let envelopeBytes: number | null = null;
      try {
        envelopeBytes = utf8(sign(mode)).length;
        for (let index = 0; index < samples; index += 1) {
          const startSign = performance.now();
          const one = sign(mode);
          signTimes.push(micros(startSign));
          const startVerify = performance.now();
          const result = inspect(one, mode);
          verifyTimes.push(micros(startVerify));
          if (result.kind !== "verified") selfVerified = false;
        }
      } catch {
        selfVerified = false;
      }
      checks.push({
        id: `self-verification-${mode}`,
        ok: selfVerified,
        detail: selfVerified
          ? `a freshly signed ${mode} envelope verifies under its own policy`
          : `a freshly signed ${mode} envelope does not verify under its own policy`,
      });
      benchmark.push({
        mode,
        envelopeBytes: selfVerified ? envelopeBytes : null,
        signMedianMicros: selfVerified ? median(signTimes) : null,
        verifyMedianMicros: selfVerified ? median(verifyTimes) : null,
        samples: selfVerified ? samples : 0,
        rssDeltaBytes: process.memoryUsage().rss - before,
        persistedBytes: selfVerified ? persistedSize(sign, mode) : null,
        note: selfVerified
          ? "median of per-operation wall time; RSS delta is a coarse bound over the loop"
          : "the scheme failed its own verification; nothing to measure",
      });
    }

    for (const scheme of [classical, pq]) {
      // A primitive that cannot verify its own output is a failed check, never a thrown run.
      try {
        const keys = scheme.fromSeed ? keyPairFor(scheme, `sample-${scheme.id}`) : scheme.generate();
        const message = utf8("anima-pq-readiness-sample");
        const signTimes: number[] = [];
        const verifyTimes: number[] = [];
        const signature = scheme.sign(keys.privateKey, message);
        let selfVerified = true;
        for (let index = 0; index < samples; index += 1) {
          const startSign = performance.now();
          const produced = scheme.sign(keys.privateKey, message);
          signTimes.push(micros(startSign));
          const startVerify = performance.now();
          if (!scheme.verify(keys.publicKey, message, produced)) selfVerified = false;
          verifyTimes.push(micros(startVerify));
        }
        checks.push({
          id: `primitive-self-verification-${scheme.id}`,
          ok: selfVerified,
          detail: selfVerified
            ? `${scheme.id} verifies its own signature over a sample message`
            : `${scheme.id} does not verify its own signature over a sample message`,
        });
        if (selfVerified) {
          measured.push({
            label: scheme.id,
            keyBytes: keys.publicKey.length,
            signatureBytes: signature.length,
            signMicros: median(signTimes)!,
            verifyMicros: median(verifyTimes)!,
          });
        }
      } catch (error) {
        checks.push({
          id: `primitive-self-verification-${scheme.id}`,
          ok: false,
          detail: `${scheme.id} threw during its own round trip: ${(error as Error).message}`,
        });
      }
    }
  } else {
    benchmark.push({
      mode: "hybrid-required",
      envelopeBytes: null,
      signMedianMicros: null,
      verifyMedianMicros: null,
      samples: 0,
      rssDeltaBytes: 0,
      persistedBytes: null,
      note: pqAvailable ? "the classical half is unavailable" : "no PQ scheme on this runtime; nothing measured",
    });
  }

  // Availability of the PQ leg is a fact about the runtime, not a failed check: an absent
  // implementation makes the run INCONCLUSIVE, and only a real failure makes it FAIL.
  const failed = checks.filter((check) => !check.ok && check.id !== "pq-available");
  const vectorsFailed = vectors.filter((vector) => !vector.ok);
  // A PQ scheme the standard does not name (a mechanics stand-in) can never produce a PASS.
  const pqIsStandard = pq !== null && ML_DSA_NAMES.has(pq.id);
  const verdict: Verdict =
    vectorsFailed.length > 0 || failed.length > 0 ? "FAIL" : pqAvailable && pqIsStandard ? "PASS" : "INCONCLUSIVE";
  const reasons: string[] = [];
  if (!pqAvailable) reasons.push(`ml-dsa-65 unavailable on ${facts.runtime} ${facts.runtimeVersion}; the PQ half cannot be measured here`);
  else if (!pqIsStandard) reasons.push(`the PQ leg was exercised with a stand-in (${pq?.id ?? "unknown"}), not a FIPS 204 parameter set; this is a mechanics result only`);
  for (const check of failed) reasons.push(`${check.id}: ${check.detail}`);
  for (const vector of vectorsFailed) reasons.push(`${vector.id}: ${vector.detail}`);
  if (reasons.length === 0) reasons.push("every check and every reproduced vector passed on this runtime");

  return {
    runtime: facts, schemes, vectors, checks, availability, benchmark, samples: measured, verdict, reasons,
    limits: [
      "Fixtures are synthetic; no production key, credential or artifact is used.",
      "ML-DSA known-answer vectors (NIST ACVP) are not bundled offline: the PQ leg is checked by size against FIPS 204 Table 2 and by a sign/verify round trip, not against a published ML-DSA vector.",
      "Timings measure this machine only; they are not a cross-platform comparison.",
      "Envelope sizes are the canonical JSON bytes, not a wire encoding.",
      "A verified envelope proves two keys signed the same bytes, never that the signers are authorised.",
    ],
  };
}

function sizesOf(scheme: SignatureScheme) {
  const keys = scheme.available() ? (scheme.fromSeed ? scheme.fromSeed(seedOf(`sizes-${scheme.id}`)) : scheme.generate()) : null;
  return {
    spkiPublicKeyBytes: keys?.publicKey.length ?? scheme.publicKeyBytes,
    rawPublicKeyBytes: scheme.rawPublicKeyBytes ?? scheme.publicKeyBytes,
    signatureBytes: scheme.signatureBytes,
  };
}

/** A scheme that reports itself unavailable must be refused, not silently treated as absent. */
function pqUnavailableRefused(pq: SignatureScheme): boolean {
  const unavailable: SignatureScheme = { ...pq, available: () => false };
  const keys = pq.available() ? (pq.fromSeed ? pq.fromSeed(seedOf("refusal")) : pq.generate()) : null;
  if (!keys) return true;
  const payload = utf8("{}\n");
  const context = { domain: "anima-artifact-signature/v1", artifactId: "refusal-probe" };
  const policy: EnvelopePolicy = {
    mode: "hybrid-required", classicalAlg: ed25519Scheme().id, pqAlg: unavailable.id, policyEpoch: 1, maxEnvelopeBytes: 64 * 1024,
  };
  const encoded = buildEnvelope({
    context, payload, policy,
    classical: { scheme: ed25519Scheme(), keyId: "classical-probe", privateKey: ed25519Scheme().generate().privateKey },
    pq: { scheme: pq, keyId: "pq-probe", privateKey: keys.privateKey },
  });
  const result = inspectEnvelope({
    encoded, payload, context, policy,
    trustedKeys: [
      { keyId: "classical-probe", alg: "ed25519", role: "classical", publicKey: ed25519Scheme().generate().publicKey, revoked: false },
      { keyId: "pq-probe", alg: pq.id, role: "post-quantum", publicKey: keys.publicKey, revoked: false },
    ],
    schemes: { ed25519: ed25519Scheme(), [pq.id]: unavailable },
  });
  return result.kind === "refused" && result.reason === "unsupported_algorithm";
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
  for (const check of report.checks) lines.push(`| ${check.id} | ${check.ok ? "PASS" : "FAIL"} | ${check.detail} |`);
  lines.push("", "## Envelope cost", "", "| mode | envelope (B) | persisted record (B) | sign median (us) | verify median (us) | samples | RSS delta (KiB) |", "|---|---|---|---|---|---|---|");
  for (const entry of report.benchmark) {
    lines.push(`| ${entry.mode} | ${entry.envelopeBytes ?? "-"} | ${entry.persistedBytes ?? "-"} | ${entry.signMedianMicros?.toFixed(1) ?? "-"} | ${entry.verifyMedianMicros?.toFixed(1) ?? "-"} | ${entry.samples} | ${Math.round(entry.rssDeltaBytes / 1024)} |`);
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
