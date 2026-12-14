# Design: psychoscript as the guest engine for a model-written program

anima #427. This change qualifies the guest engine for the program tool and records what it does and does not stop.
It ships no program tool, no decision store and no remote transport, and nothing under `src/codemode` is reachable
from the server or the CLI.

## Decision

**Model-written programs run on psychoscript**, a confined interpreter: programs are compiled to bytecode and run on
a VM with no file system, network, process, timers, `eval`, `Function`, `Proxy` or `Reflect`. Every effect goes through a
host function the embedder grants.

**Pin: 0.16.1, exact.** The owner's direction on #427 (2026-11-26) pinned 0.3.0. On 2026-12-11 the owner decided to
move the pin forward because 0.3.0 had fallen thirteen releases behind a project that ships daily. The suite below
was measured on 0.16.1; it was also run once on 0.3.0 for comparison (see "Measured differences"). Snapshots
(suspend and resume) stay short-lived and are never stored across an upgrade.

**Moving the pin again** means: change the version, run `bun test __tests__/codemode` and `bun src/codemode/qualification.ts`
on Bun 1.4.4, read any failing canary, and update `QUALIFIED_VERSION` in the same change. The suite fails on a
version mismatch on purpose.

## Runtime requirement

psychoscript needs Bun 1.4 or newer. The repository pins 1.4.4 (`.bun-version`) and CI installs exactly that. Every
place the agents run must match it before the program tool ships; `bunSatisfies` and a test make the check explicit.

## What the escape set proves

`src/codemode/qualification.ts` holds 19 attempts over seven categories (file read, file write, network, process
spawn, environment, host globals, dynamic code), at least two per category. Two rules keep a "blocked" honest:

- **Expected reason.** An attempt is blocked only when it failed with the expected error (for example
  `Unknown identifier 'Bun'` or `Cannot import "fs"`) or returned the expected value. Failing for any other
  reason is `unproven`; succeeding is `reached`. This is the failure class that sank the earlier child-process
  attempt, where attempts "passed" because the probe itself was broken.
- **Positive control.** Each attempt is paired with the same operation through a granted host function, which must
  succeed in the same configuration. A test also grants the guest `fetch` and `eval` and checks that the matching
  attempts then report `reached`, so the set demonstrably detects a real reach.

Result on 0.16.1: all 19 blocked for the expected reason, all controls succeeded
(`bun src/codemode/qualification.ts` prints `PROVEN`). Timeouts work: a loop that never yields and a host call that
ignores its abort signal both end at `timeoutMs`; a host call that listens receives the abort.

## Known limits, with a decision for each

| Limit | Measured (Bun 1.4.4, Linux) | Decision |
|---|---|---|
| Guest can assign to built-in prototypes | `Object.prototype.x = 1` and `Array.prototype.push = ...` work inside a run. The README says prototype mutation is not possible, so that claim is wrong for property assignment. It does not leak: the next run, another runtime and the host all see untouched built-ins. | Accepted (owner, 2026-11-26), pinned by a test. Guest code never shares state with the host. |
| No memory limit | An allocation loop is ended only by `timeoutMs`: about 550 MB in 5 s on 0.3.0 and 1.4 GB in 5 s on 0.16.1. | **Mitigate: run the guest in a supervised child** (below). |
| A regular-expression match cannot be interrupted | A catastrophic pattern ran 0.7-1.2 s regardless of input length, then the host engine answered `false`; the deadline was overshot by up to 20% on 0.3.0. It is bounded here, but it returns a silently wrong `false`. | Accepted with the child, which can be killed; tell the model in the tool description that very long or nested patterns may answer `false`. |
| Output and logs | The result is cut at `maxOutputBytes` (about 10 KB for a 10 KB cap) and console output is bounded. | Use the cap; pinned by a test. |

**Supervised child (proposed here, the owner confirms on review).** The program tool should run psychoscript inside a
supervised child process, the same shape work tools already use: the supervisor can kill it at the deadline and an OS
memory ceiling applies, neither of which psychoscript provides. Cost measured on the same machine: a child that
imports psychoscript and runs an empty program takes about 0.26 s end to end, against 0.1 s for the first runtime in
an existing process and 0.2 ms for later ones. A program replaces several model rounds, and model time is about 93%
of session step time, so 0.26 s is small next to what a program is meant to save. Rejected: in-process with only
`timeoutMs`, because one runaway allocation would take down the process that holds the other sessions.

## Measured differences between 0.3.0 and 0.16.1

- Default `sort()` of numbers: 0.3.0 returned `[1, 10, 9]` (plain JavaScript order); 0.16.1 returns `[1, 9, 10]`
  (numeric). The owner's direction already listed numeric sorting as a deviation to put in the tool description;
  a canary test pins it so the next bump cannot change it silently.
- Prototype assignment, eval, Function, imports, ambient globals, timeouts and the output cap behave the same on both.
- Error text gained a stack (`at <program>:1:8`) on 0.16.1; the suite matches on the first line only.

## Overhead (item 3)

`bun src/codemode/overhead.ts 1000` on Bun 1.4.4, three runs: first runtime in the process about 100 ms (cold), later
runtimes about 0.2 ms; per call of a granted synchronous function about 2.5-3.7 us inside a program against about
0.1-0.2 us for the host calling it directly; per call of a granted async function about 12-16 us against about 0.3 us;
resident growth about 46 MB over the whole measurement. These are interpreter costs, no model is involved. The saving
the program tool is for is model rounds, which this change does not measure.

## Measurement harness (item 4, harness only)

`src/codemode/bench.ts` fixes the task set, the arms and the metrics **before** any arm runs, so the program tool
cannot pick a task set that flatters its own arm. It ships no product code for either later arm and needs no model to
be exercised.

- **Task set:** six tasks in `BENCH_TASKS` — a rename, an off-by-one fix, extracting a constant, a search whose
  answer is written to a file, a counted aggregate, and a failing-test addition. Each has a hidden check over the
  finished tree; the check text is never part of the prompt.
- **Behavioural, bounded checks.** A check states the expected behaviour first and then observes it. `fix-off-by-one`
  imports the module and requires `sum([1, 2, 3]) === 6` (and `sum([]) === 0`, `sum([5]) === 5`), rather than looking
  for a substring that the untouched fixture already contains. `add-test-case` runs the task's own test file twice,
  once against the fixture's `divide` and once against a wrong variant that returns `0` for a zero divisor, and
  requires the suite to pass the first and fail the second; the prompt states the contract (`divide(1, 0)` stays
  `Infinity`) so a correct test asserts it. Every check is tested against the untouched fixture and against a
  plausible wrong answer, so a check that cannot fail is caught before it feeds a pass rate.
- **Arms:** `direct-tools` (one call at a time), `program-tool` (one model-written program calling the same tools) and
  `assistant-code-mode` (the owner's own code mode, where applicable). The two later arms report `skipped` with a
  reason until their product code exists — never a stand-in number.
- **Same model for every arm**, recorded with the result, and several runs per arm (`--runs`, default 3).
- **Metrics:** model rounds, wall time, tokens and pass rate, per run and per arm. Tokens are recorded when a provider
  reports them and shown as `not reported` otherwise, never estimated.
- **One command:** `bun src/codemode/bench.ts --runs 3` prints the table for every arm and run.

The harness's only offline planner is `scripted`, a fixed replay of the calls each task needs. It proves the harness
end to end and fixes the round count a correct direct-tools run needs, but it has no provider: its tokens are
`not reported` and its 100% pass rate measures the harness, not a model. Still-unproven: the **measured** direct-tools
baseline, which needs a provider-backed planner and a reachable model service this environment does not have, and the
program-tool arm, which has no product code yet. `baseline.md` names exactly what that slice must record.

## What this change does not do

- No program tool, no decision store, no remote transport, no change to the direct tools or the sandbox.
- **No measurement of model rounds and no measured direct-tools baseline (item 4 of the direction).** The harness and
  its fixed, behavioural task set ship here; a provider-backed run is a follow-up and this change does not close #427.
- No dependency reachable from the server or the CLI: psychoscript is imported only under `src/codemode` and
  `__tests__/codemode`.
