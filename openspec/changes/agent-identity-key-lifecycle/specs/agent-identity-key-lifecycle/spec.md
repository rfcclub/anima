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
- **WHEN** a signature is verified against a covering trusted checkpoint
- **THEN** signatures made at or after the declared compromise are refused (`key-compromised`), earlier ones return `historical-evidence` with `currentAuthorization: false` and `compromisedKey: true`

#### Scenario: AC-6 Continuity, backup and no secrets
- **WHEN** an identity rotates, migrates hosts and recovers from compromise, or a backup is restored, or metadata/audit is exported
- **THEN** the stable agent ID and its synthetic memory survive every key change, the restored store yields the same identity and authority decisions, and exports carry no private material; an unreadable store fails closed (`trust-unavailable`)
