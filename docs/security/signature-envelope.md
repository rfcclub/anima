# Versioned signature envelopes

`src/security/signature-envelope.ts` is the one typed signing/verification
interface for security-sensitive ANIMA signatures. It exists so algorithms and
keys can migrate without silently weakening trust or rewriting identity and
history.

## Inventory: what counts as a security-sensitive signature

Collected before any code changed (issue #769), so the integration scope is
driven by what actually exists rather than by what the design imagined.

| Artifact | Where | Algorithm | Verdict |
| --- | --- | --- | --- |
| Issue-authority receipt `anima-issue-authority/v1` | `src/review-loop/issue-signature.ts` | Ed25519, raw 32-byte key | **In scope.** Wrapped by an explicit legacy read policy (`src/security/issue-receipt-legacy.ts`); see below. |
| Colony Mesh enrollment grants | `packages/identity-runtime/src/mesh-enrollment.ts` | EdDSA (Ed25519) compact JWS | **Out of scope for the wire format.** The JWT is Colony Mesh's contract, not ANIMA's, and is produced and consumed by the `identity-runtime` adapter. Left unchanged. |
| Web-chat bridge IPC HMAC | `src/web-chat/ipc.ts` | HMAC-SHA256 over `time\nnonce\nbody` | **Out of scope.** Local, single-machine request authentication with a shared process secret, not a portable signed artifact. It already bounds time and nonce and compares in constant time. |
| GitHub App JWT | `src/tools/github-app.ts` | RS256 | **Out of scope by decision.** GitHub owns the wire format; the App key stays behind its external adapter and is not re-signed or re-encoded. |

Deliberately **not** signatures, and therefore never routed through this module:
ordinary checksums, UUIDs, content hashes (`bodySha256`-style digests), commit
SHAs, and review attempt markers. They are integrity/identity *labels*, not
proofs of authorship, and treating them as signatures would only invite a
future caller to confuse the two.

## Envelope

The wire form is canonical JSON with exactly these fields:

```json
{"alg":"ed25519","exp":1700000060000,"iat":1699999999000,"iss":"operator-1",
 "kid":"key-1","nonce":"nonce-1","payload":{...},"purpose":"issue-authority",
 "sig":"...","v":"anima-envelope/v1"}
```

- `v` is the schema version (`SCHEMA_VERSION`). An unknown, missing or
  differently spelled version is refused; there is no "closest version".
- `alg`, `kid`, `iss`, `purpose`, `iat`, `exp`, `nonce` are **signed**. Moving a
  payload to another envelope, or editing one metadata field, invalidates the
  signature.
- The signature covers `SIGNING_DOMAIN + canonicalJSON(envelope without sig)`.
  The domain string (`anima-signed-envelope/v1\n`) is a separate prefix, so an
  envelope signature can never be replayed as a signature over some other
  ANIMA structure, and the payload itself cannot smuggle the prefix.

## Canonicalization

`canonicalizeJson` accepts only values with exactly one JSON spelling:

- object keys sorted by code unit, no whitespace, `,`/`:` separators;
- integers only (no floats, no `NaN`, no `Infinity`, no `-0`, no
  `BigInt`, no `Number.MAX_SAFE_INTEGER + 1`);
- ASCII-only strings (a non-ASCII code point has both a literal and a
  `\uXXXX` spelling);
- plain and null-prototype objects only, no class instances, no `Date`, no
  `Map`, no getters, no `undefined` array holes;
- acyclic only, and nested no deeper than 64 levels (a cycle has no finite
  JSON spelling; the bound keeps a pathological document off the stack).

Anything else returns `null` and is refused rather than normalized.
`canonicalizeJson` never throws: cycles, excessive nesting and accessors that
throw are all "no single spelling", and a signer that cannot produce a
canonical envelope returns `null` instead of crashing (SE-1).

The reader compares the wire bytes against the *same* bounded encoder the
writer used, so a supported payload cannot be signed in one member order and
refused in another. Integer-like member names (`"2"`, `"10"`) are the sharp
case: JavaScript enumerates them numerically, so `JSON.stringify` would not
reproduce the canonical order. Round-trip tests include such payloads (SE-1).

Test vectors live in `__tests__/security/signature-envelope.test.ts` (SE-1).

## Trusted policy

Verification always takes a `SignaturePolicy` supplied by the caller; nothing
in the envelope and nothing an LLM produces is trusted for policy. The policy
fixes the allowed algorithms, the trusted keys (with `kid`, `alg`, `purpose`,
`issuer`, validity window and optional `revokedAt`), the expected `purpose`
and `issuer`, the current time, and the size limit. A malformed policy is a
refusal (`policy_invalid`), never a default.

Checks run in this order: policy validity → size and ASCII bounds → canonical
parse → schema version → algorithm (known **and** allowed) → shape → key
lookup → policy binding (purpose, issuer) → key binding (alg, purpose, issuer)
→ revocation → validity windows and clock skew → age → key material (32 raw
bytes, small-order rejected) → signature bytes → signature. Freshness is *not*
decided by inspection: see below.

Fail-closed cases covered by tests: algorithm confusion and unknown algorithms
(SE-3), key substitution and duplicate key ids (SE-4), tampered metadata and
payload (SE-5), unknown versions and malformed/oversized input (SE-6),
revoked/expired/not-yet-valid keys, expired/future envelopes and replay
(SE-7).

## Inspection versus acceptance

Two entry points share the same cryptographic checks:

- `inspectEnvelope()` is a read-only inspection. It answers "do these bytes
  carry a valid signature under trusted policy?" and never consumes state. A
  policy that requires freshness refuses here with `freshness_unsupported`.
- `acceptEnvelope()` is the acceptance API. After the signature verifies it
  makes a single atomic, fail-closed claim of the scoped nonce through
  `claimNonce(scope)`, where the scope is
  `purpose \n issuer \n kid \n nonce` (see `replayScope`). A guard that
  returns `false`, throws or is missing refuses with `replayed` /
  `policy_invalid`. The claim runs **only** for a cryptographically verified
  envelope, so unauthenticated bytes can never burn a nonce. There is no
  read-only freshness mode, and a nonce is never reusable outside its scope.

`acceptEnvelope()` still reports `authorization: 'unproven'`: accepting that a
fresh, validly signed envelope arrived is not a grant of authority.

## Signature validity is not authorization

Every result — verified or refused — carries `authorization: 'unproven'` and
`automaticMerge: false`, and the unproven list names what a signature cannot
establish (`authorization`, `issuer`, `custody`, `revocation`, `replay`). A
verified envelope exposes digests and identity metadata only; it never exposes
the signed payload as a decision and never carries an `approved` flag.

`payloadSha256` is the SHA-256 of the *canonical payload bytes* only, so the
same payload can be recognised across re-signing and migration. Envelope
metadata is covered by `envelopeSha256` (the whole wire document) and by the
signature itself.

This preserves the existing issue-signature semantics: a signature match shows
that a key signed those bytes. It does not establish who controls the key, does
not grant review or work authority, and does not permit an automatic merge.
Those remain separate, explicit decisions (see `docs/merge-standard.md`).

## Legacy read policy and migration window

Artifacts created before the envelope keep verifying through an **explicit**
`LegacyReadPolicy`: an id, a mandatory `until` epoch-ms bound, the `kid` of the
trusted registry entry it is bound to, an explicit historical `alg` allowlist,
and a reader that must return `true`. It is only consulted when the document is
not a JSON object (so a real envelope can never fall back) and only while
`now < until`.

The adapter is bound to *one* registry entry, not to a captured copy of a key:

- the named `kid` must exist in trusted policy — otherwise `unknown_key`;
- its `alg` must equal the adapter's historical algorithm, and that algorithm
  must still be compiled **and** still listed in `allowedAlgorithms` —
  otherwise `unsupported_algorithm` / `key_alg_mismatch`. Removing either
  retires the legacy path with no fallback;
- its purpose and issuer must match trusted policy;
- it must be unrevoked (`key_revoked`) and inside its validity window
  (`key_not_yet_valid` / `key_expired`);
- the reader is then handed *that entry's* public key
  (`read(encoded, trustedPublicKey)`), so verification always uses the key whose
  policy was checked. A sibling live key for the same purpose can never launder
  a receipt signed by a revoked or different key.

Legacy results report the bound `kid` and add `freshness` to the unproven list;
freshness requirements cannot be satisfied from a legacy artifact at all
(`freshness_unsupported`). Because a legacy artifact has no separate payload,
its `payloadSha256` is the whole artifact digest — it is *not* comparable with
an envelope's payload digest.

Internally, the legacy read path returns its own `legacy` variant carrying a
complete `EnvelopeInspection`, so a verified receipt is never funnelled through
the `refused` field: the two result shapes stay distinct and the caller's
discriminating `kind` check remains exhaustive.

`issueReceiptLegacyPolicy()` in `src/security/issue-receipt-legacy.ts` is the
concrete wrapper for the existing `anima-issue-authority/v1` receipt. It names
the trusted `kid` instead of capturing key bytes, reads, never re-signs and
never rewrites a stored receipt. Its `id` is validated at construction: an empty
or non-string id throws immediately rather than deferring to `policy_invalid`.

## Rollback policy

- There is no fallback from a failed envelope check to the legacy reader. Once a
  document is envelope-shaped, a bad signature, bad version or revoked key is
  final (SE-8, IL-2).
- Rolling back the code cannot resurrect a disallowed algorithm: the algorithm
  must be both compiled into `KNOWN_ALGORITHMS` and listed in the caller's
  policy, and an unknown identifier is refused before any key material is
  touched. Removing an algorithm from the policy is sufficient to retire it.
- Revocation is monotonic. `revokedAt` is honoured regardless of the current
  time, so a key marked revoked never verifies again, and a legacy artifact is
  bound to the exact key it verifies with, so it can never outlive that key's
  revocation or be accepted because a different key is still live.
- Retiring an algorithm from `allowedAlgorithms` (or from
  `KNOWN_ALGORITHMS`) disables both new envelopes and legacy adapters that name
  it. Nothing in an envelope, and nothing a model produces, can re-enable it.
- Retiring a legacy artifact is done by letting its `until` pass and removing
  the `legacy` entry from policy. Both refusals (`legacy_disabled`,
  `legacy_invalid`) fail closed and are not retried with looser rules.
- No custom cryptographic primitives: all signing and verification uses
  `node:crypto` (Ed25519), and no ANIMA-owned code parses or manipulates curve
  arithmetic beyond the documented small-order public-key rejection.
