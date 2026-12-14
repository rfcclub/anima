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
| pull-request pointer | the work's recorded pull request (`works.pr_number`/`pr_head`), carried as metadata |
| verifier receipt | an observation that names the session it verified and the revision it saw; a recorded pointer is not one |
| redaction | `src/work/publish-secrets.ts` (`redactSecrets`), the same scanner the publish gate uses |

`traceFromStore` reads through a narrow `TraceStoreReader` interface that `WorkStore` already satisfies, so
the collector needs no change to the store and no test-only coupling. An absent work or session returns
`null` rather than an empty trace that could be mistaken for a real one.

## Trace shape

- `version` (`TRACE_VERSION = 1`): a reader refuses a version it does not know.
- `workId`, `sessionId`, `attemptId`: the three identifiers the intent names. A blank value — an empty or
  whitespace-only string — is absent in every field the builder normalizes, so a blank session ID or end time
  becomes `null` plus its `missingData` entry, exactly as an omitted one.
- `harness`: agent, provider, model, profile, and the runtime module/version/adapter.
- `events`: `seq`, `at`, `kind`, `outcome`, optional `durationMs`/`stopReason`/`detail`.
- `usage`, `pullRequest`, `verifierReceipt`, `stopReason`: the last facts an attribution needs. `pullRequest` is
  the stored pointer and says nothing about this session; `verifierReceipt` is only set from an observation that
  names both the session and the revision it saw.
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

- a value under a sensitive column name (`secret`, `password`, `authorization`, `credential`, `api_key`,
  `private_key`, and `token` when it names a credential) is replaced by `[redacted]`, whatever it holds;
  operational counters such as `inputTokens` are not credentials and survive. A content noun (`memory`,
  `transcript`, `identity`) marks a value as private only when it is not merely qualified by an operational
  head: `memory` and `agentIdentity` hold remembered text or who the agent is, so their values go, while
  `memoryBackend` (which store), `transcriptPath` (where it is written) and `identityVersion` (which revision)
  are metadata a trace exists to explain and survive. The safe direction is content: a key that is not clearly
  operational stays redacted;
- every free-form string outside `detail` — event kind, outcome and stop reason, harness labels, ids,
  timestamps — goes through the same redaction and the same length bound, so no field is a way around it;
- detail keys themselves are redacted as text, so a key cannot carry a path or an address;
- free text runs through the existing `redactSecrets` scanner, so a credential inside a message is caught
  even though the column name is innocent;
- absolute home paths (`/Users/…`, `/home/…`) and email addresses are replaced by `[redacted]`.

The collector does not export the relay conversation-session identifier the store records on `tool-started`:
it is an unrelated identifier, so only the host's own work-session id reaches the trace. Non-sensitive
operational facts survive unchanged: redaction is not blanket erasure, because a trace that lost its iteration
numbers would explain nothing.

## Bounds

Four bounds apply, each a finite positive integer or the default (`0`, `NaN` and `Infinity` fall back to the
default rather than switching a bound off):

- `maxEvents` (default 200) keeps the newest events and records `truncated-events:<dropped>`.
- `maxDetailChars` (default 2000) caps every string inside an event detail or a receipt detail, keeping the
  event, and records `detail-truncated:<seq>`. When a detail is still oversized after the string cap (many
  short keys), a `{"truncated":true}` marker row replaces it. The bound is raised to the marker's own
  serialized size (18 characters) when a caller asks for less: the bound a trace reports is the bound it
  honours, so no reportable limit can be violated by the truncation marker itself.
- `maxFieldChars` (default 200) caps every other free-form string in the trace.
- `maxMissingData` (default 50) caps the diagnostics list itself: a long history that produces one diagnostic
  per dropped duplicate or truncated detail keeps the first N-1 markers plus one `omitted-diagnostics:<n>`
  summary, so `missingData` cannot grow without bound while the event list is trimmed.

The whole serialized trace is therefore bounded, not only its event count.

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

A receipt the builder recorded as `verified: false` is treated as absent by both the loop and the premature
completion checks: it is the builder's way of saying the receipt does not name this session, so it can neither
hide a repeated call nor turn an early `done` into an unattributable failure.

A quota stop with no quota-specific provider error cites the `session-stop` event that recorded it, never an
earlier `provider-call` that succeeded: a successful call is not evidence of a refusal. The runtime-fault
matcher is anchored (`^(?:vm-start|worker)`) so an ordinary message that merely contains the word "worker" is
not a fault.

With no failed or blocked event and no matching stop cause, the class is `unknown`, the confidence is `0`,
the hypothesis is `null` and `unknownReason` says no evidence was found. A passing trace therefore
classifies as `unknown` rather than as a failure.

## Trajectory comparison

`compareTrajectories(passing, failing)` first compares the harness identity field by field (not by
`JSON.stringify`, whose output follows property insertion order); different harnesses are
reported (`sameHarness: false`) and never compared, because the difference would prove nothing. For the
same harness it compares the whole of both runs, not only their shared prefix: the first extra sequence of a
longer run is a divergence too, reported with the absent side as `null`. It reports that `seq` with each
side's event kind, the event kinds present in the passing run and absent from the failing one, and the
stop-reason change.

## Limitations

- The classifier is rule-based over recorded strings; a provider that reports a novel message shape lands
  in `unknown` rather than being guessed.
- `traceFromStore` has no per-session usage of its own: usage is a named gap unless the caller supplies the
  cost-ledger figures.
- The store records that a tool step began and how its marker ended, never the tool's own result. A step that
  the store closed therefore has an `unknown` outcome with `stepState` and `resultRecorded: false`, and a
  `tool-outcomes-unknown:<n>` diagnostic; closing is a lifecycle fact, not success.
- A `tool-started` event with no work-session id cannot be tied to the requested session; it is counted and
  reported as `unattributed-steps:<n>` rather than silently dropped. A step that names a different work
  session is counted as `steps-other-session:<n>` for the same reason: the other session's action is not
  this trace's, but an unnamed omission would still make the trace look complete.
- No observation in the store binds a pull request to the session that produced it, so `traceFromStore` returns
  no verifier receipt (a named gap) and carries the recorded pointer as metadata only.
- `missingData` names a gap but does not distinguish "the store never had it" from "the feature that would
  have recorded it does not exist yet".
- Nothing in production calls the builder in this change; wiring it into a repair loop is a separate,
  separately approved step.
