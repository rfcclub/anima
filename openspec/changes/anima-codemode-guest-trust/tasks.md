# Tasks: psychoscript qualification (anima #427, part 1)

- [x] Add psychoscript 0.16.1 (exact) and its lockfile entries, installed with Bun 1.4.4.
- [x] `src/codemode/qualification.ts`: 19 attempts over seven categories, each with a control; fail-closed runner.
- [x] `__tests__/codemode/psychoscript-qualification.test.ts`: escape set, detector test, deadlines, known limits, canaries.
- [x] `src/codemode/overhead.ts`: startup and per-call cost against the host calling directly.
- [x] `design.md`: pin decision, runtime requirement, limits with a decision each, measured differences, overhead.
- [x] `src/codemode/bench.ts`: fixed six-task set with behavioural, bounded checks, three arms, rounds/wall/tokens/pass rate, one command; `__tests__/codemode/bench.test.ts` includes a check-rejects-wrong-work group.
- [x] `baseline.md`: the offline `scripted` run, with what it does and does not measure.
- [ ] Follow-up: the measured (provider-backed) direct-tools baseline (item 4); needs a reachable model service.
- [ ] Follow-up: confirm the supervised-child decision before the program tool (#414) is built.
