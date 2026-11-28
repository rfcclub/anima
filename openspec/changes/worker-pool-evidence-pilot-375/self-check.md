# Self-check: worker-pool evidence pilot (#375)

Bounded pilot of an evidence-first verification workflow on the worker-pool slice of #275. The pool is a
pure state machine plus one check that drives the real `container-runner` HOME handling. It is not wired
into production; #275's approval record and design are untouched.

## Claims

- SC-1: `createWorkerPool` gives every concurrently reserved session a distinct slot, returns the same slot
  for a repeated reservation of one session, and a full pool refuses with the snapshot unchanged and no
  reservation state created for the waiting session; the first freed slot serves exactly that session.
- SC-2: a slot is reused only after positive cessation proof. Unproven cessation quarantines the slot with
  its reason; a snapshot restored after a host exit quarantines every slot occupied at exit; only a later
  `confirmCessation` frees it.
- SC-3 (via the real `createContainerRunner`): a resumed session gets a fresh per-session HOME, inherits no
  readiness marker or credential, and the previous HOME is removed after proven cessation.
- Invalid capacity, session id and snapshot input is refused before any state exists (fail closed).

## Evidence

Every envelope below is a command that exited 0 and whose full output is stored verbatim in `evidence/`.
Runs that deliberately exit non-zero (the RED replay and the two neighbour suites) are quoted in
"Non-zero runs, not counted as proof" below, because `seal-gate`'s `EvidenceChecker` treats any non-zero
`exit_code` in this array as blocking `MISSING_EVIDENCE` — see the pilot assessment. `verify-bundle.py`
enforces that split, and that every path named here exists.

```json
[
  {
    "type": "command",
    "name": "pilot-checks",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "bun test __tests__/work/worker-pool.test.ts",
    "exit_code": 0,
    "output": "bun test v1.3.14 (0d9b296a)\n\n__tests__/work/worker-pool.test.ts:\n(pass) worker pool: one slot, one session (SC-1) > every concurrently reserved session receives a distinct slot [0.30ms]\n(pass) worker pool: one slot, one session (SC-1) > reserving the same session twice returns the same slot and never spends a second one [0.03ms]\n(pass) worker pool: a full pool refuses without side effects (SC-1) > a refusal consumes no session and leaves the waiting work's reservation state untouched [0.08ms]\n(pass) worker pool: no slot reused without proven cessation (SC-2) > an unproven stop quarantines the slot, so a full pool keeps refusing [0.03ms]\n(pass) worker pool: no slot reused without proven cessation (SC-2) > a slot is reused only after positive cessation proof [0.03ms]\n(pass) worker pool: restart (SC-2) > a restored pool quarantines every slot that was occupied when the host died [0.07ms]\n(pass) worker pool: restart (SC-2) > a real bun process writes the snapshot; the restored pool still refuses the dead session's slot [16.25ms]\n(pass) worker pool: inputs are checked (fail closed) > invalid capacity, session ids and snapshots are refused [0.18ms]\n(pass) fresh per-session home (SC-3) > a resumed session gets a new HOME and inherits no readiness marker or credential [1029.98ms]\n\n 9 pass\n 0 fail\n 54 expect() calls\nRan 9 tests across 1 file. [1169.00ms]\n",
    "artifact": "evidence/tests.txt"
  },
  {
    "type": "command",
    "name": "mutation-replay",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/mutation-red.py",
    "exit_code": 0,
    "output": "{\n  \"restored\": true,\n  \"mutations\": {\n    \"share-slot-one\": {\n      \"applied\": true,\n      \"property\": \"SC-1 no slot is concurrently assigned to two sessions\",\n      \"exit_code\": 1,\n      \"failing_tests\": [\n        \"worker pool: a full pool refuses without side effects (SC-1) > a refusal consumes no session and leaves the waiting work's reservation state untouched\",\n        \"worker pool: no slot reused without proven cessation (SC-2) > a slot is reused only after positive cessation proof\",\n        \"worker pool: no slot reused without proven cessation (SC-2) > an unproven stop quarantines the slot, so a full pool keeps refusing\",\n        \"worker pool: one slot, one session (SC-1) > every concurrently reserved session receives a distinct slot\",\n        \"worker pool: one slot, one session (SC-1) > reserving the same session twice returns the same slot and never spends a second one\",\n        \"worker pool: restart (SC-2) > a real bun process writes the snapshot; the restored pool still refuses the dead session's slot\",\n        \"worker pool: restart (SC-2) > a restored pool quarantines every slot that was occupied when the host died\"\n      ],\n      \"caught\": true\n    },\n    \"side-effect-on-refusal\": {\n      \"applied\": true,\n      \"property\": \"SC-1 a refused reservation leaves the pool and the waiting work untouched\",\n      \"exit_code\": 1,\n      \"failing_tests\": [\n        \"worker pool: a full pool refuses without side effects (SC-1) > a refusal consumes no session and leaves the waiting work's reservation state untouched\",\n        \"worker pool: no slot reused without proven cessation (SC-2) > a slot is reused only after positive cessation proof\"\n      ],\n      \"caught\": true\n    },\n    \"reuse-quarantined-slot\": {\n      \"applied\": true,\n      \"property\": \"SC-2 a slot is not reused without positive cessation proof\",\n      \"exit_code\": 1,\n      \"failing_tests\": [\n        \"worker pool: no slot reused without proven cessation (SC-2) > a slot is reused only after positive cessation proof\",\n        \"worker pool: no slot reused without proven cessation (SC-2) > an unproven stop quarantines the slot, so a full pool keeps refusing\",\n        \"worker pool: restart (SC-2) > a real bun process writes the snapshot; the restored pool still refuses the dead session's slot\",\n        \"worker pool: restart (SC-2) > a restored pool quarantines every slot that was occupied when the host died\"\n      ],\n      \"caught\": true\n    },\n    \"trust-restored-snapshot\": {\n      \"applied\": true,\n      \"property\": \"SC-2 a restart does not reuse a slot whose cessation was never reported\",\n      \"exit_code\": 1,\n      \"failing_tests\": [\n        \"worker pool: restart (SC-2) > a restored pool quarantines every slot that was occupied when the host died\"\n      ],\n      \"caught\": true\n    }\n  },\n  \"summary\": {\n    \"mutations\": 4,\n    \"caught\": 4,\n    \"missed\": [],\n    \"source_restored\": true\n  }\n}\n",
    "artifact": "evidence/mutation-red.json",
    "reading": "Each of four deliberately broken pools (shared slot, side effect on refusal, reused quarantined slot, trusted restored snapshot) turned the suite red; the runner restored src/work/pool.ts byte-for-byte and reports the count, so a survivor cannot be hidden."
  },
  {
    "type": "command",
    "name": "pool-build",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "bun build src/work/pool.ts --target bun --outdir $TMPDIR/poolbuild",
    "exit_code": 0,
    "output": "Bundled 1 module in 4ms\n\n  pool.js  5.47 KB  (entry point)\n\n",
    "artifact": "evidence/build.txt",
    "reading": "A typecheck could not run (no node_modules in this sandbox); this bundle is the weaker substitute and is labelled as such below."
  },
  {
    "type": "command",
    "name": "orca-verify",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "orca verify worker-pool-evidence-pilot-375",
    "exit_code": 0,
    "output": "\u26a0  phase.json not found \u2014 running in degraded mode (no state enforcement)\n\n\u2713 worker-pool-evidence-pilot-375\n  Coverage: 100% (9/9)\n  Verdict: PASS\n",
    "artifact": "evidence/orca-verify.txt",
    "reading": "Coverage bookkeeping only: it maps the 9 spec scenarios to 9 named assertions. It is not evidence that the assertions are strong \u2014 the mutation replay above is."
  },
  {
    "type": "command",
    "name": "pilot-metrics",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/pilot-metrics.py",
    "exit_code": 0,
    "output": "{\"changes\": 70, \"verdicts\": 444, \"self_checks_parsed\": 86, \"self_checks_with_nonzero_exit\": 3, \"self_checks_without_parsable_evidence\": 1}\n",
    "artifact": "evidence/pilot-metrics.txt",
    "reading": "Every number in the pilot assessment below is reproduced by this command from committed verdict files and self-checks; none is an estimate."
  },
  {
    "type": "command",
    "name": "bundle-traceability",
    "commit": "362b98fe5172627871b61d8f4454145e32b98b29",
    "command": "python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/verify-bundle.py",
    "exit_code": 0,
    "output": "{\"ok\": true, \"artifacts_checked\": 12, \"machine_evidence_entries\": 6, \"commit_under_test_checked\": true, \"problems\": []}\n",
    "artifact": "evidence/verify-bundle.txt",
    "reading": "Checks the bundle's own claim: every artifact path named here and in the prose exists, the commit under test is a real ancestor of HEAD, machine evidence holds only passing commands, and no placeholder is left. It does not judge check strength."
  }
]
```

### Non-zero runs, not counted as proof

| Run | Exit | Why it is not proof | Log |
| --- | --- | --- | --- |
| RED before implementation | 1 | `Cannot find module '../../src/work/pool'` — the suite cannot pass without the module, which is the point of the RED step, but a red run proves nothing about behaviour | `evidence/base-replay.txt`, `evidence/red-absent-module.txt` |
| Neighbour suites on this commit | 1 | 17 pass, 2 skip, 2 fail, both `EPERM: posix_spawn 'ps'` in `__tests__/work/supervisor.test.ts` | `evidence/neighbor-suites.txt` |
| Neighbour suites on base `5737ae4d` | 1 | the identical two failures, run from a detached worktree — so they are environmental, not regressions | `evidence/base-neighbor-suites.txt` |
| Gate runs 1–3 on this change | 3 (`REVISE`) | all three blocked; runs 1–2 on `TEST_GAP` (`test_log` came from an entry whose command lacked `test`), run 3 on three `MISSING_EVIDENCE` findings for the earlier non-zero envelopes | `.harness/gate-verdicts/` (tracked, as for other changes) |

Commit under test: `362b98fe5172627871b61d8f4454145e32b98b29`. Base: `5737ae4d99dccbcbb87edc5ecb6da24e265a06d0`.

Artifact paths are relative to this change directory; each run is recorded verbatim in `evidence/`.
`evidence/verify-bundle.py` fails when any of these statements stops being true.

### Real vs fake vs claim

| Check | Kind | What it actually exercises |
| --- | --- | --- |
| SC-1, SC-2, inputs | real module, in-process | `src/work/pool.ts` as written; no fakes |
| "a real host process writes the snapshot" | real `bun` subprocess | a second process writes a snapshot and exits; the restored pool refuses the dead slot |
| SC-3 fresh HOME | real `container-runner.ts`, **fake container binary** (a Python script standing in for the VM) | HOME creation, marker/credential absence, HOME removal — **not** a real VM run |
| "the pool is used in production" | claim only | unwired; no production caller |

### Traceability

`.traceability.yaml` maps all 9 scenarios to the 9 named assertions in
`__tests__/work/worker-pool.test.ts`; `orca verify` resolves that map.

## Pilot assessment (#375)

Collected by `evidence/pilot-metrics.py` over committed `openspec/changes/*` data. Sample: **n = 1** pilot
change, against **70** baseline changes carrying **444** stored `gate-code` verdicts. The pilot change is
excluded from the baseline population: its own verdict history grows with every gate run, so counting it
there would let the baseline move as this file is edited. This is descriptive, not a controlled comparison:
the pilot change was written by an agent already told to produce this evidence, so any advantage may be the
instruction, not the format.

| Measure | Baseline (70 changes, 444 verdicts) | Pilot (#375) |
| --- | --- | --- |
| Verdicts per change (review/rework cycles proxy) | median 6, min 2, max 20 | 3 (all `REVISE`, see below) |
| Latest verdict not pass-like | 3 of 70 changes | pilot is not counted here; its latest is `REVISE` |
| Lead time to review | **missing** — verdict files carry no start/end timestamp | **missing** |
| Gate false-positive observations | 42 blocking `MISSING_EVIDENCE` findings across 29 of 444 verdicts (6.5%) with evidence text `Command failed with exit_code N` | 3 such findings on the pilot's own third verdict |
| Self-checks quoting a non-zero exit in machine evidence | 3 of 86 parsable self-checks (1 more has no parsable block) | the pre-fix version of this file was one of them |

Observed false positive, with its cause: `seal-gate`'s `EvidenceChecker` marks every `command` envelope
with a non-zero `exit_code` as blocking `MISSING_EVIDENCE`, without reading the author's explanation. The
pilot's first three gate runs recorded exactly this: run 1 and 2 blocked with `TEST_GAP` because `test_log`
came from an evidence entry whose command text did not include `test`, and run 3 blocked with three
`MISSING_EVIDENCE` findings for the two neighbour suites and the RED replay that this file used to list as
evidence. The fix here is to keep non-zero runs in prose with their logs linked, and to name the test
command first — not to argue the gate down. That is a workaround for a gate limitation (tracked separately
in the repo), not a proof the workflow is sound. `evidence/verify-bundle.py` now enforces it.

What the format demonstrably buys, and what it does not:

- Buys: every claim maps to a commit, command, exit code and stored log; real/fake/claim is stated per
  check, so a reviewer can see that SC-3 is a fake-VM check without reading the test. The mutation replay
  is the one signal that distinguishes "9 tests pass" from "9 tests would catch a broken pool", and
  `verify-bundle.py` turns "a reviewer can trace this" into a command that fails when a link breaks.
- Does not buy: any measured reduction in review time or rework. Both are **missing** — no timestamps
  exist, and n = 1 cannot support a causal claim.

**Recommendation: adjust and continue at small scale.** Keep the evidence bundle, the mutation replay and
the bundle checker; they caught a real weakness (the gate's exit-code rule) and made the fake-vs-real
boundary explicit. Fix the remaining format defect before expanding: the gate should distinguish "a quoted
red run" from "a missing proof", so the prose workaround is not load-bearing. Do not expand to Garden Hub or
Colony Mesh until a second and third change have produced measurements, so lead time and rework can be
compared with at least a small sample.

## Known Limitations

- No real VM (Apple `container`) run: SC-3 uses a controlled fake binary. The two real-VM cases in
  `container-runner.test.ts` stay skipped exactly as on base.
- The full `bun test` suite is not a clean signal in this sandbox (598 pass / 103 fail / 6 errors, mostly
  permission-related). It was not compared suite-wide against base, so it is reported, not claimed.
- `bun run typecheck` could not run: `node_modules` is absent (`Cannot find type definition file for
  'bun-types'`). Type safety here rests on `bun build` of `src/work/pool.ts` succeeding, which is weaker.
- The pool's contract only *consumes* cessation verdicts; it does not prove them. Whether a session really
  stopped remains `stopAndProve`'s job (`src/work/supervisor.ts`), and where that cannot prove cessation the
  slot stays quarantined — a deliberate false-negative (refusing capacity) rather than a false positive.
- The pilot's `orca verify` ran in degraded mode (`phase.json not found`), so it checked the scenario map,
  not state enforcement.
- The three pilot gate verdicts are tracked under `.harness/gate-verdicts/`; `pilot-metrics.py` excludes
  them from the baseline so the baseline cannot move as this file is edited.
- One other change (`room-scoped-context-channels`) has a self-check with no parsable evidence block; it is
  counted as unparsable rather than as clean, so the 3-of-86 rate is over parsable files only.
- Pilot sample is one change. Every comparison above is descriptive.

## Unresolved Assumptions

- A production caller would persist `snapshot()` at an exit-safe point; the pilot proves the restore
  behaviour, not the persistence wiring.
- Quarantine is only relieved by `confirmCessation`; if no operator ever confirms, capacity is lost. That
  trade-off is intended for the pilot and untested for long-run capacity pressure.
- The 6.5% false-positive rate is over stored verdict files, not over a hand-labelled sample; a reviewer
  who disagrees with labelling a quoted red run a false positive would count it lower.
