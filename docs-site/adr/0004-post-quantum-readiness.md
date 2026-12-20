# ADR-0004: Post-quantum readiness experiment (isolated, non-production)

**Status:** Proposed (experiment only). No production behaviour changes, no dependency added, no rollout. This ADR
records what an isolated experiment measured; it does not authorize a migration.

## Context

Anima #771 asks for a post-quantum-readiness evaluation, not a migration: use standardized NIST PQC in an
isolated experiment, never a custom primitive or an ad hoc hybrid protocol.

Two standardized algorithms are relevant:

- **ML-DSA (FIPS 204)** for signatures — the subject of this experiment.
- **ML-KEM (FIPS 203)** for key establishment — only relevant if ANIMA owned a key-establishment protocol. It
  does not: ANIMA's transport security is TLS, terminated by upstream-supported stacks (Bun/Node `Bun.serve`,
  proxies), and its GitHub authentication is a GitHub App JWT. Neither is ANIMA's protocol to change
  unilaterally, so ML-KEM is out of scope here by the issue's own condition.

The intent also requires "maintained crypto implementations and actual Bun/platform support", so the experiment
does not vendor a PQC library. It uses the algorithm the platform's own crypto provider offers, and it says so
when the provider offers nothing.

## Decision

**Build the experiment; do not adopt it in production.** Concretely:

1. A versioned dual-signature envelope (`src/experiments/pq/envelope.ts`) for synthetic ANIMA-owned artifacts.
2. A scheme port (`src/experiments/pq/schemes.ts`) over `node:crypto` only — Ed25519 for the classical half,
   FIPS 204 ML-DSA-44/65/87 for the post-quantum half.
3. An offline readiness harness (`src/experiments/pq/readiness.ts`, runner `scripts/pq-readiness.ts`) that
   judges the runtime it runs on and prints a PASS / FAIL / INCONCLUSIVE verdict.
4. Nothing in the ANIMA runtime imports any of it; there is no default change and no automatic rollout.

## Envelope design (what is enforced, not asserted)

The envelope is canonical JSON with a version tag, the artifact context, the payload SHA-256 and one half per
role. Each half signs its own exact signing input, which binds the version, the full context, the policy mode and
epoch, the payload hash, its own role, its key id and its algorithm label.

Under `hybrid-required`:

- **Both halves must be present.** A missing required half is `missing_half`; a policy that emitted only one half
  is `policy_mismatch`. There is no fallback path that accepts the half that happens to be there.
- **Both halves must validate against independently trusted keys**, taken from a registry the relying party
  supplies. Trust is never read from the envelope.
- **Both halves must cover the same bound payload and context**: same version, same context bytes, same policy
  mode and epoch, same payload hash. A re-hashed or re-contextualised envelope is `payload_mismatch` or
  `context_mismatch`.
- **Key substitution is refused**: a classical key in the PQ slot is `key_role_mismatch`, an unknown id is
  `key_unknown`, an algorithm swap is `algorithm_mismatch`, a revoked key is `key_revoked`.
- **A verified envelope still claims no authority.** It returns `authority: "unproven"` and a fixed list of
  unproven dimensions: issuer, custody, clock, lifetime, revocation, policy.

## Measured results

Hardware: Apple M4, 10 cores, 24 GiB, macOS (darwin 25.4.0, arm64). Sample count: 64 iterations per measured
loop, median of per-operation wall time, three independent runs; a cell shows `median (range across the three run
medians)`.

Every mode is measured **independently and only against the schemes it needs**, so a runtime without ML-DSA still
reports a classical-only row instead of reporting nothing:

| runtime | crypto provider | ML-DSA available | classical-only | pq-only | hybrid-required | verdict |
|---|---|---|---|---|---|---|
| Bun 1.3.14 | BoringSSL (bundled) | no | **measured** | unavailable | unavailable | **INCONCLUSIVE** |
| Node 26.5.0 | OpenSSL 3.6.3 | yes (ml-dsa-44/65/87) | **measured** | **measured** | **measured** | **PASS** |

Bun 1.3.14, classical-only (the only mode it can perform):

| metric | value |
|---|---|
| envelope | 430 B |
| persisted record | 540 B |
| sign median | 21.5 us (20.5–22.9) |
| verify median | 32.5 us (31.6–35.4) |
| samples | 64 |

Node 26.5.0 / OpenSSL 3.6.3, all three modes:

| mode | envelope (B) | persisted record (B) | sign median (us) | verify median (us) | samples |
|---|---|---|---|---|---|
| classical-only (Ed25519) | 430 | 540 | 88.3 (64.7–158.6) | 119.5 (84.2–205.5) | 64 |
| pq-only (ML-DSA-65) | 4735 | 4838 | 640.5 (512.8–1238.0) | 167.6 (142.4–438.9) | 64 |
| hybrid-required | 4901 | 5026 | 763.9 (534.6–1344.0) | 317.2 (232.8–518.3) | 64 |

Primitive cost, same runtime and sample size:

| algorithm | public key (SPKI DER, B) | signature (B) | sign median (us) | verify median (us) |
|---|---|---|---|---|
| Ed25519 | 44 | 64 | 95.2 (68.8–201.1) | 101.4 (76.8–226.1) |
| ML-DSA-65 | 1974 | 3309 | 678.5 (383.9–816.1) | 138.2 (117.6–296.3) |

Published vectors, reported as two independent claims per RFC 8032 §7.1 TEST 1–3 because they can fail separately:
the published signature **verifies** under the published public key (verification only), and signing the published
seed **reproduces** the published public key and signature bytes exactly. Both pass on both runtimes.

**Methodology.**

- *Capability probes are outside the timing loops.* `available()` generates a key on the platform adapters, so it is
  called once per adapter and memoized, and the harness probes before any loop. The default scheme table is a
  process-wide singleton for the same reason: building a fresh adapter per `inspectEnvelope` call would re-probe
  inside the verification path. A micro-benchmark of `inspectEnvelope` alone on Bun 1.3.14 (classical-only, 64
  samples, three runs) puts a verification at ≈33–37 us with fresh adapters per call and ≈24–26 us with the shared
  table, so the probe was roughly a quarter of the number it was measuring. The timings therefore contain no key
  generation.
- *What the timings do contain.* Each sample is one full public-API operation: `buildEnvelope` (canonical context,
  payload SHA-256, one sign per required half, JSON serialisation, size check) and `inspectEnvelope` (decode,
  canonical-form check, policy/context/payload binding, registry checks, base64 decode, one verify per half). The
  envelope key material is derived once, before the loop; the DER re-parsing of that key inside each operation is
  kept deliberately, because a real verifier pays it per request. These are **end-to-end envelope** numbers, not
  primitive numbers — the primitive table above is the same loops with no envelope around them.
- *Ranges, not a single number.* Sign timings on a laptop vary by 2–3× between runs (see the ranges); the sizes are
  exact and identical across runs. Treat the ranges as the honest uncertainty and the medians as indicative.
- *RSS is an endpoint delta.* The reported value is `process.memoryUsage().rss` after the loop minus before it, per
  mode. It is **not** a peak and **not** an upper bound: measuring a peak needs a fresh process per mode. It is
  reported to show order of magnitude, not to justify a memory budget.
- *Persistence is bytes, not a store.* The persisted record is the envelope embedded in a versioned record
  (`anima-pq-record/v1`), the shape a store would hold; nothing is written to disk.

Reading the numbers: the hybrid envelope is about **11.4× the size** of the classical-only envelope (persisted
record **9.3×**), and the hybrid sign median is about **8.7×** the classical-only sign median. That ratio is a ratio
of two noisy medians — the per-run ratios ranged 3.4–20.8× — so prefer the additive view: hybrid sign median minus
classical-only sign median is ~675 us, about one ML-DSA-65 signature at these medians (678 us). The cost is
dominated by the ML-DSA signature (3309 B) and public key (1974 B), not by the format: the envelope's own framing is
~160 B over the sum of the two signatures.

## Dependency maturity, interoperability and operations

**Dependency maturity.** No new dependency was added. The PQ leg comes from the platform crypto provider, which is
the most boring choice available and the only one that needs no supply-chain review:

| provider | ML-DSA source | maturity signal |
|---|---|---|
| OpenSSL 3.6.3 (Node 26) | native `ml-dsa-44/65/87` key types | the reference implementation; FIPS 204 shipped in OpenSSL 3.5 |
| BoringSSL (Bun 1.3.14) | absent | the bundled provider exposes no ML-DSA |

If adoption ever needs ML-DSA on Bun, that is a new decision: either a maintained, pinned PQC package (a
supply-chain surface this experiment deliberately does not open) or signature work in a sidecar process.

**Interoperability.** Keys and signatures cross the port boundary as standard SPKI and PKCS#8 DER and raw
signatures, so an envelope made here can be checked by any FIPS 204 implementation that speaks DER — the envelope
adds a version tag and a canonical signing input, not a private encoding. The canonical signing input is JSON;
it is *not* a standardized format, so a second implementation must reuse this module's exact signing input rather
than the JSON Web Signature profile. JOSE/COSE ML-DSA profiles exist but adopting one is a separate decision,
because their key and algorithm identifiers would become a compatibility contract.

**Operational limits.** A hybrid envelope is 4901 B (5026 B as a persisted record) and hybrid verification is
233–518 us on the reference machine, so an endpoint that accepts one must bound envelope size (the policy
carries `maxEnvelopeBytes`, checked before any crypto) and bound verification cost per request; otherwise a
peer can make ANIMA do ML-DSA work for free. Key custody, rotation and revocation are represented in the
envelope's trusted-key registry (`revoked`) but are not implemented as a lifecycle.

**Compatibility.** The experiment changes no existing format: `src/review-loop/issue-signature.ts` (the existing
Ed25519 receipt) is untouched, and nothing in `src/` or `packages/` imports the experiment.

## Verdict and recommendation

**PASS for the experiment's own question on Node 26.5.0; INCONCLUSIVE on Bun 1.3.14.** The envelope holds its
rules on both runtimes. On Bun the harness measures the classical-only baseline and marks pq-only and
hybrid-required `unavailable`, naming the missing `ml-dsa-65`, and the overall verdict stays INCONCLUSIVE because
the hybrid question — the actual #771 question — was not answered there.

Recommendation: **do not adopt in production now.**

- The ANIMA runtime is Bun, whose bundled BoringSSL has no ML-DSA today. Adoption would mean either adding a
  maintained PQC dependency (a new supply-chain surface, to be evaluated and pinned) or moving signature work to
  a sidecar — both separate decisions.
- Adoption also needs an inventory of which artifacts actually require PQ signature durability, plus envelope
  versioning across releases and a key lifecycle (issuance, rotation, revocation, custody) that does not exist
  yet. The experiment deliberately proves only that two keys signed the same bytes.
- A hybrid envelope increases the size of every signed artifact and every verification path; a denial-of-service
  budget (max envelope bytes, verification cost per request) must be set before any endpoint accepts one.

## Non-goals and limits

- **No ML-KEM.** ANIMA owns no key-establishment protocol; TLS and GitHub JWT stay with upstream-supported stacks.
- **No production credentials, network calls or default behaviour change.** The harness is offline, uses synthetic
  keys, and writes only to stdout.
- **No published ML-DSA known-answer vector is bundled.** The PQ leg is checked by FIPS 204 Table 2 sizes and by
  round trip, not against a NIST ACVP vector; the report labels that limit rather than hiding it.
- **Platforms measured:** macOS 26.4 (arm64) under Bun 1.3.14 and Node 26.5.0. Linux and Windows are not measured
  here; the report states the runtime it ran on, and a CI or Windows run is separate evidence.
- **Persisting an envelope** is not implemented beyond the canonical bytes: the report measures size, not a store.

## Reproduction

```sh
bun test __tests__/experiments          # envelope, harness and runner suites
bun scripts/pq-readiness.ts             # verdict for the Bun runtime
bun build scripts/pq-readiness.ts --outfile "${TMPDIR:-/tmp}/pq-report.mjs" --target node --format esm
node "${TMPDIR:-/tmp}/pq-report.mjs"             # verdict for a Node runtime with OpenSSL 3.5+
```
