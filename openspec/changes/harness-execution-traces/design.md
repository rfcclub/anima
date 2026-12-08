# Design: structured execution traces and evidence-backed failure attribution

## Overview

One new module, `src/work/execution-trace.ts`, reads facts the work loop already records and produces a
versioned trace. It adds no store, no scheduler, no emitter and no production call site: nothing changes
until a caller (a repair loop, an operator command, a test) asks for a trace or a diagnosis.

## Reused instrumentation

Everything the trace needs already exists, so the builder is a join rather than a second pipeline:

| Trace field | Existing source |
| --- | --- |
| work / attempt IDs, harness identity | `works` (`WorkRecord.author`, `provider`, `model`), the session reservation |
| session ID, start/end time, stop reason | `work_sessions` (`listSessions`) |
| ordered actions and outcomes | `work_events` (`session-reserved`, `tool-started`, `session-closed`) and `work_steps` (open steps are `unknown`) |
| token/time/cost | the cost ledger (`provider_calls` / `token_usage`), supplied by the caller that has it |
| verifier receipt | the work's recorded pull request (or, for a caller that has one, the review receipt) |
| redaction | `src/work/publish-secrets.ts` (`redactSecrets`), the same scanner the publish gate uses |

`traceFromStore` reads through a narrow `TraceStoreReader` interface that `WorkStore` already satisfies, so
the collector needs no change to the store and no test-only coupling. An absent work or session returns
`null` rather than an empty trace that could be mistaken for a real one.

## Trace shape

- `version` (`TRACE_VERSION = 1`): a reader refuses a version it does not know.
- `workId`, `sessionId`, `attemptId`: the three identifiers the intent names. A blank session ID becomes
  `null` plus a `missingData` entry.
- `harness`: agent, provider, model, profile, and the runtime module/version/adapter.
- `events`: `seq`, `at`, `kind`, `outcome`, optional `durationMs`/`stopReason`/`detail`.
- `usage`, `verifierReceipt`, `stopReason`: the last three facts an attribution needs.
- `limits`: the bounds that were applied, carried with the trace so a reader can interpret a truncation.
- `missingData`: named gaps only. It is never a substitute for a value.

## Ordering, restart and missing data

Events are ordered by `seq` — the host's own sequence, never renumbered — with a stable tiebreak on input
order, so a restart that appends out of order still reads in order. The first event of a duplicated `seq`
wins and `duplicate-event-seq:<n>` is recorded; the collision is reported, not silently resolved. An absent
session ID, end time, usage or receipt becomes `null` plus one named marker. Nothing is defaulted to a
plausible value, and in particular an absent usage is never a measured zero (matching
`src/cost/usage.ts`).

## Redaction

Redaction is the default and applies to every string that leaves the builder:

- a value under a sensitive column name (`token`, `secret`, `password`, `authorization`, `credential`,
  `api_key`, `private_key`, `memory`, `transcript`, `identity`) is replaced by `[redacted]`, whatever it
  holds;
- free text runs through the existing `redactSecrets` scanner, so a credential inside a message is caught
  even though the column name is innocent;
- absolute home paths (`/Users/…`, `/home/…`) and email addresses are replaced by `[redacted]`.

Non-sensitive operational facts survive unchanged: redaction is not blanket erasure, because a trace that
lost its iteration numbers would explain nothing.

## Bounds

`maxEvents` (default 200) keeps the newest events and records `truncated-events:<dropped>`.
`maxDetailChars` (default 2000) caps every string inside one event's detail, keeping the event, and records
`detail-truncated:<seq>`. When a detail is still oversized after the string cap (many short keys), a marker
row with a truncated preview replaces it rather than writing an over-limit row.

`BoundedTraceSink` is a process-local holder, explicitly not a durable store: at most N attempts per work
(newest wins, re-inserted attempt replaces itself) and at most M works (oldest work evicted). It can name
the works it holds so a caller never assumes a dropped trace is present.

## Failure attribution

`classifyFailure` returns exactly one of `provider-quota`, `tool-policy`, `context-overflow`, `loop`,
`premature-completion`, `runtime-fault`, `unknown`, with:

- `evidence`: event references (`seq`, `kind`, `reason`) that exist in the trace. A class is only reported
  with at least one citation.
- `confidence` in `0..1`: a class backed by an explicit recorded event scores higher than one inferred from
  the stop cause alone.
- `hypothesis`: `{ module, scope, change }` — the machine-readable repair hypothesis the intent asks for,
  naming a proposed module scope (`src/providers`, `src/session`, `src/tools`, `src/work`).
- `modelBlame: false`: always. A failed trajectory is evidence about the harness, not a verdict about the
  model, so no class blames it by default.

The order of checks matters and is deliberate:

1. context overflow before quota — both arrive as a provider error, and only the message separates them;
2. runtime fault before loop — a VM or worker fault also stops the run early;
3. loop before tool refusal — a repeated identical call is a control problem even if each call succeeded;
4. tool/policy before premature completion — a blocked run may also have declared done;
5. premature completion last among the positive classes: `done` with no verifier receipt.

With no failed or blocked event and no matching stop cause, the class is `unknown`, the confidence is `0`,
the hypothesis is `null` and `unknownReason` says no evidence was found. A passing trace therefore
classifies as `unknown` rather than as a failure.

## Trajectory comparison

`compareTrajectories(passing, failing)` first compares the harness identity; different harnesses are
reported (`sameHarness: false`) and never compared, because the difference would prove nothing. For the
same harness it reports the first divergent `seq` with each side's event kind, the event kinds present in
the passing run and absent from the failing one, and the stop-reason change.

## Limitations

- The classifier is rule-based over recorded strings; a provider that reports a novel message shape lands
  in `unknown` rather than being guessed.
- `traceFromStore` has no per-session usage of its own: usage is a named gap unless the caller supplies the
  cost-ledger figures.
- `missingData` names a gap but does not distinguish "the store never had it" from "the feature that would
  have recorded it does not exist yet".
- Nothing in production calls the builder in this change; wiring it into a repair loop is a separate,
  separately approved step.
