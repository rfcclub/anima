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
  `Map`, no getters, no `undefined` array holes.

Anything else returns `null` and is refused rather than normalized. A signer
that cannot produce a canonical envelope returns `null` instead of throwing.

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
→ revocation → validity windows and clock skew → age → replay → key material
(32 raw bytes, small-order rejected) → signature bytes → signature.

Fail-closed cases covered by tests: algorithm confusion and unknown algorithms
(SE-3), key substitution and duplicate key ids (SE-4), tampered metadata and
payload (SE-5), unknown versions and malformed/oversized input (SE-6),
revoked/expired/not-yet-valid keys, expired/future envelopes and replay
(SE-7).

## Signature validity is not authorization

Every result — verified or refused — carries `authorization: 'unproven'` and
`automaticMerge: false`, and the unproven list names what a signature cannot
establish (`authorization`, `issuer`, `custody`, `revocation`, `replay`). A
verified envelope exposes digests and identity metadata only; it never exposes
the signed payload as a decision and never carries an `approved` flag.

This preserves the existing issue-signature semantics: a signature match shows
that a key signed those bytes. It does not establish who controls the key, does
not grant review or work authority, and does not permit an automatic merge.
Those remain separate, explicit decisions (see `docs/merge-standard.md`).

## Legacy read policy and migration window

Artifacts created before the envelope keep verifying through an **explicit**
`LegacyReadPolicy`: an id, a mandatory `until` epoch-ms bound, and a reader
that must return `true`. It is only consulted when the document is not a JSON
object (so a real envelope can never fall back), only while `now < until`, and
only if the trusted policy still has a live, unrevoked key for its purpose and
issuer. Legacy results are marked `legacy: true` and add `freshness` to the
unproven list; freshness requirements cannot be satisfied from a legacy
artifact at all (`freshness_unsupported`).

`issueReceiptLegacyPolicy()` in `src/security/issue-receipt-legacy.ts` is the
concrete wrapper for the existing `anima-issue-authority/v1` receipt. It reads,
it never re-signs, and it never rewrites a stored receipt.

## Rollback policy

- There is no fallback from a failed envelope check to the legacy reader. Once a
  document is envelope-shaped, a bad signature, bad version or revoked key is
  final (SE-8, IL-2).
- Rolling back the code cannot resurrect a disallowed algorithm: the algorithm
  must be both compiled into `KNOWN_ALGORITHMS` and listed in the caller's
  policy, and an unknown identifier is refused before any key material is
  touched. Removing an algorithm from the policy is sufficient to retire it.
- Revocation is monotonic. `revokedAt` is honoured regardless of the current
  time, so a key marked revoked never verifies again, and a legacy artifact can
  never outlive the revocation of the keys it depended on.
- Retiring a legacy artifact is done by letting its `until` pass and removing
  the `legacy` entry from policy. Both refusals (`legacy_disabled`,
  `legacy_invalid`) fail closed and are not retried with looser rules.
- No custom cryptographic primitives: all signing and verification uses
  `node:crypto` (Ed25519), and no ANIMA-owned code parses or manipulates curve
  arithmetic beyond the documented small-order public-key rejection.
