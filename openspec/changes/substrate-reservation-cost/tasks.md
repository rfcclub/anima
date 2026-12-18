# Plan: bound the cost of reserving substrate scopes

- [x] Move the existing scan into `reservationIndex` without changing behaviour.
- [x] Add a RED read-count test and a randomized equivalence test in `__tests__/substrate/default-prompt-assembler.test.ts`.
- [x] Replace the scan with a per-scope suffix minimum.
- [x] Run substrate, identity-runtime and session tests, typecheck, Orca verify, gate-plan and gate-code.

## Acceptance criteria mapping
- SC-1: The read-count test over a 2000-block input.
- SC-2: The randomized comparison with a direct scan.
