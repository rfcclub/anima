## ADDED Requirements

### Requirement: Stable identity with replaceable, versioned keys
The store SHALL keep the stable agent ID (`agentId`, `createdAt`) constant across every key change and record each credential with a key ID, monotonic per-agent version, purpose, algorithm, validity window, lifecycle state (`pending`/`active`/`retired`/`revoked`) and trust anchor. Private material SHALL NOT be accepted or stored.

#### Scenario: AC-1 Authorized enrollment only
- **WHEN** an enrollment arrives without a trusted anchor grant, with an unknown anchor, with a failed proof, or while the trust state is unavailable
- **THEN** it is refused with no identity and no audit row written; a valid grant under a configured anchor creates the identity and its first active key with `identity_created` then `key_enrolled`

#### Scenario: AC-2 Rotation preserves identity
- **WHEN** an identity rotates to a new key under a trusted anchor
- **THEN** `agentId` and `createdAt` are unchanged, the revision advances, the new key is `active` at the next version, the old key stays `active` only through the overlap (`notAfter = notBefore + overlapMs`) and then refuses authority, and the audit records `key_rotated` plus the successor `key_enrolled`

#### Scenario: AC-2 Rotation is atomic, idempotent and concurrency-safe
- **WHEN** two rotations race, a rotation carries a stale `expectedRevision`, an operation ID is replayed with different content, or a rotation is interrupted after its state write
- **THEN** exactly one rotation commits (the rest are `concurrent-rotation`), a stale view is `stale-revision`, a changed replay is `operation-replay-mismatch`, and an interrupted rotation leaves no half-written key with the pending operation visible to `pendingOperations()`/`recoverOperation()` and retryable
- **AND** the committing attempt's writes are guarded: if a competing process committed first, a rotation whose predecessor updates all affect zero rows refuses `concurrent-rotation` without inserting a second active successor, a recovery whose revocation affects zero rows refuses `already-revoked` without inserting a duplicate recovery key or audit event, and an enrollment whose identity/key inserts conflict refuses `identity-exists`/`duplicate-key`/`key-belongs-to-another-agent` (never a raw SQLite constraint error), each rolling back everything it wrote

#### Scenario: AC-3 Revocation and expiry
- **WHEN** a key is revoked (terminal), or is outside its validity window, or a stale cached revision is presented
- **THEN** `authorize` refuses it (`revoked`, `not-yet-valid`, `expired`, `stale-view`) and revocation survives restart; a retired key can still be revoked

#### Scenario: AC-3 No substitution, no cross-agent authority, fail closed
- **WHEN** a key of one agent is presented for another, an unknown key is presented, or the trust state is unavailable
- **THEN** authority is refused (`unknown-key`/`cross-agent`, `unknown-key`, `trust-unavailable`)

#### Scenario: AC-5 Compromise recovery needs independent authorization
- **WHEN** recovery from a compromised key is requested signed only by that compromised key
- **THEN** it is refused (`requires-independent-authorization`); an independent trusted anchor revokes the compromised key (`revoked`, reason `compromise`, `compromisedAt` set) and enrolls the replacement in one transaction, recording `key_revoked`, `key_enrolled` and `compromise_recovered`

#### Scenario: AC-5 Historical evidence is separate from current authority
- **WHEN** a signature is presented together with a checkpoint
- **THEN** it is accepted as `historical-evidence` only if the checkpoint is itself trusted (`checkpoint-not-verified` otherwise), is bound to this exact evidence artifact via `evidenceDigest` (`checkpoint-evidence-mismatch`), covers the claimed signing time, the claimed time is inside the key's validity window, and the trusted observation predates the earliest known compromise and revocation (`checkpoint-after-compromise`, `checkpoint-after-revocation`); signatures made at or after the declared compromise are refused (`key-compromised`). Accepted verdicts always carry `currentAuthorization: false` and `compromisedKey: true` for a later-compromised key

#### Scenario: AC-5 Grants bind the mutation they authorize
- **WHEN** an anchor grant authorizes an enrollment, rotation, revocation or recovery
- **THEN** the verifier receives the canonical, domain-separated `IdentityMutation` (domain, operation kind, `operationId`, agent, target key, replacement public key, policy fields and `{ maxAgeMs, at }` freshness) and must bind those claims; a proof for a different operation, agent, key or freshness window is refused
- **AND** recovery authority requires an anchor configured in `recoveryAnchors` that is not the anchor that enrolled or rotated the compromised key (`not-a-recovery-anchor`, `same-anchor-as-compromised-key`); an already-revoked key is refused (`already-revoked`) rather than re-revoked

#### Scenario: AC-2 Rotation relation is explicit and overlap never extends authority
- **WHEN** a key is rotated out
- **THEN** the predecessor records `supersededBy` naming its successor and its `notAfter` is `min(originalNotAfter, notBefore + overlapMs)`; `concurrent-rotation` keys on the recorded successor link, so a key merely enrolled with a finite validity window can still rotate ahead of its expiry

#### Scenario: AC-4 Interrupted operations are fenced and durably bound
- **WHEN** an operation is interrupted, recovered and retried
- **THEN** the content digest and canonical mutation survive recovery (`operation-replay-mismatch` on changed content), each attempt carries a fencing token, and an interrupted holder that wakes up later can neither apply nor complete the mutation (its writes roll back as `fenced`), even across store instances. Content hashing is canonical, so input property order cannot change the digest. A duplicate `keyId` is refused (`duplicate-key`, `key-belongs-to-another-agent`) instead of throwing, and a retirement whose `UPDATE` affects zero rows appends no audit event

#### Scenario: AC-6 Continuity, backup and no secrets
- **WHEN** an identity rotates, migrates hosts and recovers from compromise, or a backup is restored, or metadata/audit is exported
- **THEN** the stable agent ID and its synthetic memory survive every key change, the restored store yields the same identity and authority decisions, and exports carry no private material; an unreadable store fails closed (`trust-unavailable`)
