# Agent identity key lifecycle

This document is the operator procedure for the stable-identity / replaceable-key
model implemented in `src/identity-runtime/contract/agent-identity.ts` (pure
decision surface) and `src/identity-runtime/agent-identity-store.ts` (durable
SQLite store). It is a contract slice: the store is not yet wired into the
identity-runtime join path, Agora or Colony Mesh admission (see
"Cross-repo contracts" below).

## What is stable and what is replaceable

- **Stable:** the agent ID (`agentId`) and `createdAt` never change. SOUL,
  memory, relations and work history are keyed by the agent ID, so none of them
  is affected by a key change. Rotation only advances `revision` and appends keys.
- **Replaceable:** every credential. A key has a `keyId`, a monotonic per-agent
  `version`, a `purpose` (`continuity`, `mesh-enroll`, `evidence`), an
  `algorithm` (only `Ed25519` today), a validity window (`notBefore`,
  `notAfter`), a lifecycle state and the `trustAnchorId` that last authorized it.
- **Never stored here:** private key material. The store accepts and returns
  public halves only. Private material stays in the operator's secret storage.

## Lifecycle states

```
pending ──▶ active ──▶ retired ──▶ revoked
   │           │                      ▲
   └───────────┴──────────────────────┘
```

- `revoked` is terminal; a revoked key can never be reactivated.
- Every write is **guarded, not assumed**: a mutation re-reads its preconditions
  and then writes with conditional statements (insert-if-absent, update-only-if-
  still-eligible) inside one `IMMEDIATE` transaction. If a competing process
  committed first, the guarded write affects zero rows and the attempt is refused
  with a clean reason (`identity-exists`, `duplicate-key`,
  `key-belongs-to-another-agent`, `concurrent-rotation`, `already-revoked`)
  instead of raising a raw SQLite constraint error. A refusal raised after the
  transaction has begun writing rolls the whole transaction back, so a losing
  attempt leaves no partial identity, no duplicate successor or recovery key, no
  phantom audit event and no wedged pending operation.
- A rotated-out key stays `active` through the overlap window and is then
  `retired` by an explicit `retireDueKeys(agentId, now)` call. Its `supersededBy`
  field names the successor; `notAfter` is the effective end of its authority,
  capped by its own original expiry. It can still be `revoked` later if a
  compromise is discovered after rotation.

## Trust anchor (the recovery root)

- The store is constructed with a fixed `trustAnchors` list, an optional
  `recoveryAnchors` subset and one injected
  `verifyAuthorization(grant, mutation)` verifier. There is **no** method on the
  store that adds, replaces or reads an anchor; no agent- or LLM-facing surface
  can change the trust root. Changing the anchor set is a code/deploy change.
- Every enrollment, rotation, revocation and compromise recovery requires a
  `TrustAnchorGrant { anchorId, proof }` whose `anchorId` is in that list and
  whose `proof` the verifier accepts. A refusal writes nothing.
- The verifier does not receive an anonymous blob: it receives the grant **and**
  the canonical, domain-separated `IdentityMutation` being authorized (see
  "Grant binding" below), so it must check that the grant's signed claims match
  that operation, agent, target key, replacement key and freshness window.
- Pass `trustState: "unavailable"` (or run with an unreadable store) to make
  every decision fail closed (`trust-unavailable`).

### Grant binding

`IdentityMutation` is the caller-visible contract for what a proof authorizes.
`encodeIdentityMutation(mutation)` produces a canonical, key-order-independent
string prefixed with the domain separator `anima.identity.v1`. It carries the
operation kind, the `operationId`, the agent, the target key, the replacement
public key, the policy fields (`purpose`, `notBefore`, `notAfter`, `overlapMs`,
`reason`, `expectedRevision`, `compromisedKeyId`) and the freshness policy
(`{ maxAgeMs, at }`). A verifier that does not bind those fields cannot tell a
grant for one action from a grant for another, so a conforming verifier compares
them before returning `true`.

## Operator procedure

### Enroll a new agent identity

1. Generate the key material in secret storage; extract only the public half.
2. Call `enroll({ operationId, agentId, keyId, purpose, publicKey, notBefore,
   authorization })` with a grant from a configured anchor.
3. Record `agentId` and `keyId` from the returned result. The audit trail must
   show `identity_created` then `key_enrolled`.

### Rotate a key

1. Call `rotate({ operationId, agentId, keyId: newKeyId, publicKey,
   notBefore: now, overlapMs, reason: "rotation", authorization,
   expectedRevision: currentRevision })`.
2. `expectedRevision` makes a stale view fail (`stale-revision`) instead of
   forking. A rotation attempted while a previously rotated-out key still has an
   unretired successor fails `concurrent-rotation`; run `retireDueKeys` first.
   This check keys on the recorded `supersededBy` link, **not** on `notAfter`, so
   a key that was simply enrolled with a finite validity window is never mistaken
   for a half-finished rotation.
3. The predecessor's overlap is capped at its own expiry
   (`notAfter = min(originalNotAfter, notBefore + overlapMs)`): rotating does not
   extend the authority of the key it replaces.
4. After the overlap end, call `retireDueKeys(agentId, now)` to move expired keys
   to `retired`. Both keys authorize during the overlap; only the new one survives it.

### Revoke a key

Call `revoke({ operationId, agentId, keyId, reason: "operator" | "compromise" |
"expiry", authorization, expectedRevision? })`. Revocation is terminal and
survives restart; a revoked key never grants new authority.

### Recover from a compromised key

1. Treat the compromised key as untrusted: a signature by that key alone is
   **never** enough. `recoverCompromisedKey` refuses an authorization of
   `kind: "key-signature"` with `requires-independent-authorization`.
2. Obtain a grant from an **independent** recovery root. Independence is defined
   by `recoveryAuthority(...)`: the anchor must be listed in `recoveryAnchors`
   and must not be the anchor that enrolled or last rotated the compromised key
   (`same-anchor-as-compromised-key`). `operator-root` can enroll, rotate and
   revoke but can never recover; a key's own lineage cannot vouch for its
   replacement.
3. Call `recoverCompromisedKey({ operationId, agentId, compromisedKeyId,
   keyId: replacementKeyId, publicKey, reason: "compromise", authorization:
   { kind: "trust-anchor", ...grant } })`. In one transaction this revokes the
   compromised key (state `revoked`, reason `compromise`, `compromisedAt` set)
   and enrolls the replacement. The stable agent ID is unchanged.
4. An already-revoked key is refused (`already-revoked`) instead of being
   re-revoked, so the audit trail has no duplicate `key_revoked` event.

### Back up and restore

Call `backup(targetPath)` for a consistent copy (`VACUUM INTO`). Reopening the
backup yields the same identity, keys and authority decisions. Do not copy a
live WAL database file by hand.

### Host migration

Rotation with `reason: "host-migration"` under a trusted anchor moves signing to
the new host with no identity change; the old host's key is retired at the end
of the overlap. Keep the same store (or a verified backup) so the audit trail
and operation records travel with the identity.

## Recovery after interruption

Every mutation writes a `pending` intent row carrying the operation's content
digest and a random **attempt token**, then one transaction re-asserts ownership
of the row and applies the state change, the audit event and the completion
together. A crash between the two leaves the transaction unapplied and the
intent `pending`:

- `pendingOperations()` lists intents left pending by a crash.
- `recoverOperation(operationId)` marks one `"abandoned"` and clears its attempt
  token; the content digest is preserved, so a retry with different content is
  still refused.
- The interrupted holder is fenced: its next state write or completion finds the
  row no longer owned by its token, throws, and rolls the whole transaction back
  (`fenced`). A stale attempt therefore cannot apply or complete a mutation that
  recovery has since re-issued, even from another store instance.
- A retried operation id whose content changed is refused
  (`operation-replay-mismatch`); an identical completed retry replays the
  recorded result and appends no second audit event. Content hashing is
  canonical, so property order in the input object cannot change the digest.

## Evidence versus authority

Two separate questions, two separate functions:

- `authorizeKey(...)` answers **current authority**: may this key, right now,
  authorize new work? Only an `active`, in-window, purpose-matching key of the
  exact agent passes.
- `classifyHistoricalEvidence(...)` answers **history**: did this key sign this
  record? A signature is only evidence of history when all of the following hold,
  otherwise the answer is refused (no silent downgrade):
  - the checkpoint's own time is trusted (`verified: true`, else
    `checkpoint-not-verified`);
  - the checkpoint is bound to the **exact** evidence artifact: its
    `evidenceDigest` must equal the presented `evidenceDigest`
    (`checkpoint-evidence-mismatch`), so it proves that *this* record existed at
    that time, not merely that *some* record did;
  - the checkpoint's trusted time covers the claimed signing time
    (`checkpoint-not-covering-evidence`);
  - the trusted observation itself predates the earliest known compromise
    (`checkpoint-after-compromise`) and revocation (`checkpoint-after-revocation`);
    when the checkpoint is later than either, provenance is indeterminate and the
    verdict is refused rather than guessed;
  - the claimed time is inside the key's own validity window; and
  - the signature was not made at or after a declared compromise
    (`key-compromised`).

  A passing verdict returns `historical-evidence` with `currentAuthorization:
  false` and `compromisedKey: true` when the key was later found compromised.

Historical evidence never authorizes current work. A verified historical
signature is not permission to act.

## Fail-closed behaviour

- Unreadable or corrupt store: every answer is `trust-unavailable`.
- Unavailable grant trust state: every mutation refuses.
- No trusted checkpoint: evidence is refused (`no-trusted-checkpoint`); an
  unverified, unbound or post-compromise checkpoint is refused as well.
- No configured recovery root, or a recovery grant from the compromised key's
  own anchor: recovery is refused.

## No secrets in logs, model context or exports

`exportMetadata` and the audit events carry public halves, key identifiers,
states, versions, timestamps and reason codes only. They never carry private key
material, grant proofs or the store path. Prove no secret leaks by inspecting the
exported JSON in your own environment; the shipped test asserts the private PEM
body never appears in exports or audit.

## Migration compatibility

This is additive: new files plus a re-export from `@anima/identity-runtime`. No
existing module changes behaviour, so callers that do not adopt the store are
unaffected. Adopting it is opt-in: construct one `AgentIdentityStore` beside the
continuity database, pass the configured trust anchors and verifier, and route
key checks through `authorizeKey`.

## Cross-repo contracts (not implemented here)

- **identity-runtime join:** a join may carry `agentId` + `keyId`; the join path
  should call `authorizeKey` (current authority) before minting a lease, and fail
  closed on `trust-unavailable`.
- **Colony Mesh / Agora admission:** a mesh grant carries `kid`; admission should
  resolve `kid` through this store for the claiming agent and refuse a retired,
  revoked, expired or cross-agent key.
- None of these assume the other already implements signed identities; this
  slice defines the contract and the store they can adopt, and the follow-up
  wiring is a separate cross-repo intent.
