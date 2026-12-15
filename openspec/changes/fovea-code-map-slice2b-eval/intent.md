# Intent: run the fixed code-map corpus and report what it cost

Source issue: `rfcclub/anima#278` (parent intent already `orca:approved`; this is the remaining reporting slice).

## Problem

Slice 2A shipped the paired benchmark harness (`src/work/fovea-benchmark.ts`) and the fixed task set
(`__tests__/work/fixtures/fovea-benchmark.json`), but only a test can run it. The issue's third success criterion —
"a fixed task set is run with and without the map; iterations, tokens and wall time are measured and reported" —
needs an entry point a person or an operator can run, that prints the comparison and says plainly when the run could
not be performed. Without it the measurements exist only inside a `bun test` assertion, and no one can quote them.

## Desired Outcome

`bun scripts/evaluate-code-map.ts` measures the shipped corpus with fake providers and a fake `fovea` binary and
reports, per task and arm, iterations, tokens, wall time and pass/fail, plus the totals and the paired
`with - without` deltas and the map's own budgeted output. `--json` prints the structured report so a run can be
recorded. A live provider, an unreadable suite or a refused binary exits 2 with a reason; it is never read as a pass.

## Non-Goals

- Provisioning or downloading `@monotykamary/fovea` or `@ast-grep/cli`, or changing `package.json` / lockfiles.
  Supply-chain approval is still the operator's.
- A live model run or live spend: the numbers prove plumbing, never a model's behaviour.
- A new harness, a new task set, or a persistent index. This slice only runs what Slice 2A already measures.
- Changing `code_map` runtime behaviour, its sandbox, its budget or its ignore profile.

## Constraints

- Fake providers only: a live provider name is refused before a suite is read or a session runs.
- The `--fovea` binary must be an absolute path; a bare name would be resolved against a `PATH` and a working
  directory the caller did not choose.
- Exit code 2 means the evaluation could not be performed (the same convention as `scripts/crypto-inventory.ts` and
  `scripts/harness-evolution.ts`); it is never reported as a clean result.
- Exit code 1 means the corpus was measured but no run passed in either arm, so a caller checking only the exit code
  cannot read an all-failing run (an unavailable sandbox, a broken `fovea` binary) as a pass.
- The end-to-end case needs the work sandbox; on a host where the sandbox probe fails it is skipped with the probe's
  own reason rather than silently passing.

## Success Criteria

- WHEN the evaluator runs the shipped corpus THEN the report names, per task and arm, iterations, tokens, wall time
  and pass/fail, and totals both arms with the paired deltas and the map's budgeted output.
- WHEN `--json` is given THEN the output is the structured report itself, so a run can be recorded without a second
  serializer.
- WHEN a live provider is named, or the suite cannot be read, or the harness throws THEN the exit code is 2 and the
  reason names what was refused, with no report.
- WHEN a working sandbox is available THEN the shipped corpus is measured end to end with a fake `fovea` binary and
  the result is exit 0 with a report.
- WHEN a measured run passes nothing in either arm THEN the exit code is 1 while the report still records the numbers.

## Intent Approval

Parent intent approved: owner (`rfcclub/anima#278`, label `orca:approved`). This slice adds a reporting entry point
over the already-approved harness and runtime; it adds no dependency and changes no runtime path.
