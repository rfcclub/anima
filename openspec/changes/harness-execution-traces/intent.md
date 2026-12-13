# Intent: harness-execution-traces

Source issue: `rfcclub/anima#773`.

## Problem

The work loop records sessions, step markers, tool events and stop causes, but nothing joins them into one trajectory that can be compared across runs. When a run fails, the only explanation is prose in a log, and the model is the easiest thing to blame.

## Desired Outcome

- One versioned trace shape per work/session/attempt carrying the harness identity (agent, provider, model, profile, runtime module and version), ordered events with action outcome, token/time/cost usage, the verifier receipt and the stop reason.
- Secrets, identity and private memory are redacted by default; storage is bounded.
- A diagnostic classifier that separates provider/quota, tool/policy, context overflow, loop, premature completion, runtime fault and unknown, each with evidence references and a confidence. It never blames the model by default.
- Passing and failing trajectories can be compared, and a machine-readable repair hypothesis names a proposed module scope.

## Non-Goals

- A second telemetry system: reuse the work store's events, step markers, stop records and cost ledger.
- Any change to production work behavior, storage or emission without an explicit caller.
- Judging a model's competence from a failed trace.

## Constraints

- Existing trace infrastructure (work events, `work_steps`, `work_stops`, `provider_calls`, `trajectory.jsonl`) is reused, not duplicated.
- Redaction reuses `src/work/publish-secrets.ts`.
- Traces stay on the machine; nothing new is published.

## Success Criteria

- Fake-provider fixtures for each failure class.
- Redaction and bounded storage are tested.
- Trace ordering, restart and missing-data handling are tested.
- Passing and failing trajectories are compared.
- A machine-readable repair hypothesis with a proposed module scope is produced.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#773)
