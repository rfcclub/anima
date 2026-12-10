# Plan: agent identity key lifecycle

- [x] Author the Standard Orca spec and intent for rfcclub/anima#770.
- [x] Add RED tests in `__tests__/identity-runtime/agent-identity.test.ts` (synthetic agents, synthetic Ed25519 public halves only).
- [x] Implement `src/identity-runtime/contract/agent-identity.ts` and `src/identity-runtime/agent-identity-store.ts`.
- [x] Document the operator procedure, recovery trust anchor, migration compatibility and cross-repo contracts in `docs/agent-identity-key-lifecycle.md`.
- [x] Run the focused suite and the neighbouring identity-runtime suites.

## Acceptance criteria mapping
- AC-1 enrollment: `__tests__/identity-runtime/agent-identity.test.ts` -> `[AC-1] ...` (4 tests)
- AC-2 rotation/overlap/concurrency/crash: `[AC-2] ...` (5 tests)
- AC-3 revocation/expiry/replay/stale cache: `[AC-3] ...` and `[AC-4] ...` (7 tests)
- AC-5 compromise recovery and evidence separation: `[AC-5] ...` (4 tests)
- AC-6 continuity/backup/metadata/fail-closed: `[AC-6] ...` (5 tests)
