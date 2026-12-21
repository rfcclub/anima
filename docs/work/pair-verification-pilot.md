# Evidence-first verification pilot (#375, on pair mode #275)

A bounded pilot on the worker-pool slice of pair mode. It does not change the approved intent of #275 and does not
approve any implementation design for it. `src/pair/worker-pool.ts` is a small standalone module: nothing in
`PairController` calls it yet.

## What was built

| Part | File |
| --- | --- |
| Slot pool, cessation proof, per-session HOME | `src/pair/worker-pool.ts` |
| Executable safety checks (ids `WP-1`..`WP-7`) | `__tests__/pair/worker-pool.test.ts` |
| Evidence bundle builder and renderer | `src/pair/evidence.ts`, `__tests__/pair/evidence.test.ts` |
| Command that runs the checks and prints the bundle | `scripts/pair-evidence.ts` |

## Safety properties and the checks that show them

| Rule | Check | Kind |
| --- | --- | --- |
| No slot is held by two sessions; a work holds one slot | WP-1 | controlled fake |
| A full pool mints no session and leaves the waiting work and pool unchanged | WP-2 | controlled fake |
| A slot is freed only by a proof naming that slot and session | WP-3 | controlled fake |
| A crashed worker's slot stays out of service until proven | WP-4 | controlled fake |
| After a restart, every held slot is unproven | WP-5 | controlled fake |
| `proveCessation` grants proof only after exit and an empty process group | WP-6 | real runtime (POSIX processes) |
| A resumed session gets a fresh HOME; no old marker or credentials; no host secrets in env | WP-7 | mixed: real directories, no VM |

The safety boundary fails closed. When cessation cannot be shown, the slot stays `unproven` and the pool has fewer
usable slots. Nothing in the pilot frees a slot on a guess.

## Producing the evidence

```sh
bun scripts/pair-evidence.ts --gate gate-code=PASS --gate publish-guard=PASS --out evidence.md
```

The script records the commit (and whether the tree was dirty), the exact test command, and each check's outcome
read from the JUnit output. A check whose test did not run is `not-run`. Gate verdicts are copied from the flags
exactly as given; with no flag the bundle says none was recorded. It prints no coverage figure. The exit code is
non-zero when any check is not `pass`.

## What is real and what is not

- **Real runtime:** WP-6 spawns real processes and process groups on the host running the tests (needs `sh`).
- **Controlled fake:** WP-1..WP-5 use the in-memory pool. The "restart" in WP-5 is a snapshot round trip, not a host
  restart. The crash in WP-4 is signalled by the test through `markCrashed`.
- **Not exercised:** a `low` binary, a VM, several host processes sharing one pool, a durable pool store, and the
  wiring of the pool into `PairController`.
- **Rules that cannot be made deterministic here:** detecting that a worker crashed, and proving a remote VM's
  process is gone. The pool takes a proof from the caller and only checks its shape and its slot and session. A
  wrong proof from a caller defeats it. `proveCessation` is the one producer that observes a process.

## Measurements

Method for the baseline: the 20 most recent merged PRs in `rfcclub/anima` at the time of writing, read with
`gh pr list --state merged --limit 20 --json number,createdAt,mergedAt,reviews`. Lead time to review is the time from
PR creation to the first submitted review. Rework cycles are the count of `CHANGES_REQUESTED` reviews.

| Measure | Baseline (n = 20 PRs) | Pilot (n = 1 PR) |
| --- | --- | --- |
| Lead time to first review, median | 4.0 minutes (range 1.9 to 8.3) | missing: fill in from this PR after its first review |
| Time from PR creation to merge, median | 7.0 minutes (range 6.0 to 81.9) | missing |
| `CHANGES_REQUESTED` reviews | 1 across 20 PRs (1 PR affected) | missing |
| Gate false positives | missing: not recorded per PR | missing |
| Gate false negatives | missing: not recorded per PR | missing |
| Time to prepare the evidence | missing: not measured for the baseline | missing: record when the evidence is produced |

Gaps in the baseline:

- PR creation time is not the time work started, so these are review latencies and not authoring cost.
- The baseline PRs are mostly small, automated resolve-review and test changes. They are not comparable in size or
  risk to a concurrency slice.
- Gate false positives and negatives are not stored with a PR, so they cannot be counted from this data.
- The pilot has one PR. It cannot show an improvement or a cause.

## Recommendation

**Adjust, then expand once.** The evidence format cost little to build and keeps three things a reviewer usually
rebuilds from logs: the commit, the command and the real-versus-fake split. With one pilot PR and no gate
false-positive data, the pilot cannot show that review is faster or more confident.

Before wider use:

1. Record, for the next 5 or more PRs that carry an evidence bundle: lead time to first review, rework cycles, and
   every gate verdict that a reviewer later disagreed with.
2. Wire the pool into `PairController` only under a separately approved design, and add the real-process cases the
   pilot lacks (a VM or a `low` worker).
3. Stop the pilot if reviewers report that they still read the logs, or that the bundle misses a failure a gate
   found.
