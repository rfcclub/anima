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
- A rotated-out key stays `active` through the overlap window
  (`notAfter = notBefore + overlapMs`) and is then `retired` by an explicit
  `retireDueKeys(agentId, now)` call. It can still be `revoked` later if a
  compromise is discovered after rotation.

## Trust anchor (the recovery root)

- The store is constructed with a fixed `trustAnchors` list and one injected
  `verifyAuthorization(grant)` verifier. There is **no** method on the store that
  adds, replaces or reads an anchor; no agent- or LLM-facing surface can change
  the trust root. Changing the anchor set is a code/deploy change.
- Every enrollment, rotation, revocation and compromise recovery requires a
  `TrustAnchorGrant { anchorId, proof }` whose `anchorId` is in that list and
  whose `proof` the verifier accepts. A refusal writes nothing.
- Pass `trustState: "unavailable"` (or run with an unreadable store) to make
  every decision fail closed (`trust-unavailable`).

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
   forking. A rotation attempted while a previous rotated-out key has not yet
   been retired fails `concurrent-rotation`; run `retireDueKeys` first.
3. After the overlap end, call `retireDueKeys(agentId, now)` to move expired keys
   to `retired`. Both keys authorize during the overlap; only the new one survives it.

### Revoke a key

Call `revoke({ operationId, agentId, keyId, reason: "operator" | "compromise" |
"expiry", authorization, expectedRevision? })`. Revocation is terminal and
survives restart; a revoked key never grants new authority.

### Recover from a compromised key

1. Treat the compromised key as untrusted: a signature by that key alone is
   **never** enough. `recoverCompromisedKey` refuses an authorization of
   `kind: "key-signature"` with `requires-independent-authorization`.
2. Obtain a grant from an **independent** trusted anchor (for example the DR
   root, distinct from the operator root that enrolled the key).
3. Call `recoverCompromisedKey({ operationId, agentId, compromisedKeyId,
   keyId: replacementKeyId, publicKey, reason: "compromise", authorization:
   { kind: "trust-anchor", ...grant } })`. In one transaction this revokes the
   compromised key (state `revoked`, reason `compromise`, `compromisedAt` set)
   and enrolls the replacement. The stable agent ID is unchanged.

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

Every mutation writes a `pending` intent row, then one transaction applies the
state change, the audit event and the completion. A crash between the two leaves
the transaction unapplied and the intent `pending`:

- `pendingOperations()` lists intents left pending by a crash.
- `recoverOperation(operationId)` releases one (`"abandoned"`) so the same
  operation id can be retried with no half-written state.
- A retried operation id whose content changed is refused
  (`operation-replay-mismatch`); an identical completed retry replays the
  recorded result and appends no second audit event.

## Evidence versus authority

Two separate questions, two separate functions:

- `authorizeKey(...)` answers **current authority**: may this key, right now,
  authorize new work? Only an `active`, in-window, purpose-matching key of the
  exact agent passes.
- `classifyHistoricalEvidence(...)` answers **history**: did this key sign this
  record? The caller must supply `signatureVerified` and a trusted checkpoint
  (`EvidenceCheckpoint { sequence, signedAt }`) whose `signedAt` covers the
  record's claimed time. Signatures at or after a declared compromise are
  refused (`key-compromised`); earlier ones return `historical-evidence` with
  `currentAuthorization: false` and `compromisedKey: true`.

Historical evidence never authorizes current work. A verified historical
signature is not permission to act.

## Fail-closed behaviour

- Unreadable or corrupt store: every answer is `trust-unavailable`.
- Unavailable grant trust state: every mutation refuses.
- No trusted checkpoint: evidence is refused (`no-trusted-checkpoint`).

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
