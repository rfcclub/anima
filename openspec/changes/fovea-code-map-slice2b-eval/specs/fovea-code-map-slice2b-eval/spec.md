## ADDED Requirements

### Requirement: Fake-provider fixed-corpus evaluation entry point
The `scripts/evaluate-code-map.ts` runner SHALL execute the fixed fake-provider benchmark suite under identical `withoutCodeMap` / `withCodeMap` limits, refuse live providers before any session runs, and emit a human-readable comparison of iterations, tokens, wall time and code-map output budget per task and in total.

#### Scenario: EV-1 text report contains both arms and all measurements
- **WHEN** `runCodeMapEvaluation` is called with a valid suite
- **THEN** the returned text names every task id, both profiles, and contains `iterations`, `tokens`, `wall`, and `pass`

#### Scenario: EV-2 JSON form is the structured report itself
- **WHEN** `formatCodeMapEvaluation(report, { json: true })` is called
- **THEN** the output is `JSON.stringify(report)` and can be recorded without a second serializer

#### Scenario: EV-3 argument parsing refuses unsafe or unknown options
- **WHEN** `parseEvaluateCodeMapArgs` receives `--fovea fovea`, `--fovea` with no value, or `--bogus`
- **THEN** it throws with `/absolute/`, `/value/`, or `/unknown option/` respectively

#### Scenario: EV-4 live providers and unreadable suites are exit 2
- **WHEN** `runCodeMapEvaluation` is called with `providerName: "claude"` or a missing suite path
- **THEN** it returns `{ code: 2, text: /.../ }` and does not invoke the benchmark harness

#### Scenario: EV-5 a measured run returns exit 0 with both text and JSON forms
- **WHEN** `runCodeMapEvaluation` is called with a valid suite and fake provider
- **THEN** it returns `{ code: 0, report, text }` and `JSON.parse(formatCodeMapEvaluation(report, { json: true }))` equals the report

#### Scenario: EV-8 a measured run where every run failed is exit 1
- **WHEN** `runCodeMapEvaluation` returns a report whose `withoutPassCount` and `withPassCount` are both `0`
- **THEN** it returns `{ code: 1, report, text }` — the report is still returned and printed, but the exit code is not `0`
- **AND** a report with at least one pass in either arm still returns `{ code: 0 }`

### Requirement: Boundary doc for the code-map process
A boundary document (`docs/work/code-map-boundary.md`) SHALL describe the enforced guarantees of the `fovea` runner and the remaining unmeasurable gaps, so an operator can decide whether the host qualifies for Slice 2 supply-chain provisioning.

#### Scenario: S1 the boundary doc names the guarantees and the gaps
- **WHEN** an operator reads `docs/work/code-map-boundary.md`
- **THEN** it names the enforced sandbox write/network boundary, `TMPDIR`, wall-time deadline, sampled RSS limit, output cap, argument validation, and untrusted framing, and explicitly notes that a sharp allocation burst between RSS samples can transiently overshoot before termination.
