# Design: Agent identity key lifecycle and continuity

## Components

1. **Pure contract (`src/identity-runtime/contract/agent-identity.ts`)** — no I/O and no secrets.
   - `AgentIdentityRecord { agentId, createdAt, revision, keys }` is the stable identity; keys are a versioned list hanging off it.
   - `AgentIdentityKey` carries `keyId`, per-agent monotonic `version`, `purpose`, `algorithm`, base64url `publicKey`, `trustAnchorId`, `state`, `notBefore`/`notAfter`, and the timestamps (`activatedAt`, `retiredAt`, `revokedAt`, `revocationReason`, `compromisedAt`).
   - `KEY_STATE_TRANSITIONS` / `canTransitionKey`: `pending -> active|revoked`, `active -> retired|revoked`, `retired -> revoked`, `revoked -> ∅` (terminal).
   - `authorizeKey` decides **current authority** only: an active, in-window, purpose-matching key of the exact agent; unavailable trust, unknown agent/key, cross-agent, revoked, not-active, not-yet-valid and expired all refuse.
   - `classifyHistoricalEvidence` decides **history** only: needs `signatureVerified` plus a trusted checkpoint covering the claimed time; signatures at/after a declared compromise are refused, earlier ones return `historical-evidence` with `currentAuthorization: false`.

2. **Durable store (`src/identity-runtime/agent-identity-store.ts`)** — SQLite (`bun:sqlite`), WAL, `busy_timeout`.
   - Tables: `agent_identities` (stable id, `created_at`, `revision`), `agent_identity_keys` (`UNIQUE(agent_id, version)`), append-only `agent_identity_audit`, and `agent_identity_operations` (idempotency + crash recovery). Only public halves are persisted.
   - Trust anchors are fixed by `trustAnchors` at construction and verified through the injected `verifyAuthorization`; the class exposes **no** method that adds or replaces an anchor, so no agent/LLM path can change the trust root.
   - Every mutation runs through `mutate()`: it writes a `pending` intent row, then one transaction applies the state change, the audit event and the operation completion. A crash between the two leaves the intent `pending` and the transaction unapplied, so `pendingOperations()` shows it and `recoverOperation()` releases it for a clean retry.
   - `backup()` uses `VACUUM INTO` for a consistent copy; reopening a backup yields identical identity and authority decisions.
   - A database that cannot be opened or read sets `unavailable`, and every answer then fails closed with `trust-unavailable`.

## Invariants

- Rotation never changes `agentId` or `createdAt`; it only advances `revision` and appends keys, so SOUL/memory/relations/work history (keyed by `agentId`) are untouched.
- A revoked key never grants new authority (`authorizeKey` returns `revoked`, terminal), and a retired key can still be revoked when a compromise is found late.
- No cross-agent substitution: a key id resolves only inside its own agent, and a key presented for another agent is refused.
- No unauthorized enrollment/rotation/recovery: every one requires a configured trusted anchor whose proof verifies; recovery from a compromised key additionally refuses a `key-signature` authorization.
- Concurrent rotations: an unretired rotated-out key (still `active` with `notAfter`) blocks a second rotation (`concurrent-rotation`), and `expectedRevision` rejects stale views.
- Fail closed: unavailable/corrupt trust store and unavailable grant trust state both refuse.

## Known limits

- The store validates and records public keys; it does not itself verify signatures for live traffic. Callers supply `signatureVerified` for evidence and use `authorizeKey` for authority. Wiring this into the identity-runtime join path and Colony Mesh/Agora admission is a follow-up cross-repo intent.
- `retireDueKeys` is an explicit call, not a background timer.

## Rollback

New files and a package re-export only; no existing module changed behavior. Revert the commit to remove the surface.
