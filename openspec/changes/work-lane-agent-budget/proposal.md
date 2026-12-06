## Why

The work lane gives every work record its own finite allowance (`maxSessions`,
`workWallMs` in `WorkCaps`) and ends the work when it is gone. Running out of a
per-task number says nothing about whether the task can still be finished, so
approved issues sit open and approved while no agent will ever pick them up.
What a limit is meant to protect is how much an agent consumes, not how long a
task turns out to take.

## What Changes

- Move the allowance from the work record to the agent. A work keeps only the
  bounds of one session (`sessionWallMs`, `maxIterationsPerSession`).
- Spending budget never moves a work to `blocked`. A refused or unanswered
  request leaves its works waiting, with the request as the reason.
- Add a budget request: what was done, what is left, how much more is asked
  for. It is granted automatically when it shows progress since the previous
  grant and stays within a ceiling; otherwise a person decides once.
- A grant continues the work from its last handoff with no operator command.
- Re-arm works blocked only by the old per-work allowance, once, behind the
  existing recovery tree checks.
- Report each agent's remaining budget, open requests and waiting works.
- **BREAKING (config)**: `WorkCaps.maxSessions` and `WorkCaps.workWallMs` stop
  bounding a work. Existing records stay readable; their stored values are
  interpreted under the new rule rather than deleted.

## Capabilities

### New Capabilities
- `work-lane-agent-budget`: agent-held execution budget, budget requests with
  evidence, automatic and manual grants, one-time re-arm of allowance blocks.

### Modified Capabilities
- `castle-work-loop`: `reserveSession` no longer blocks on a per-work session
  count or total time; the work store gains budget accounting and requests.

## Impact

- `src/work/config.ts` — `WorkCaps` loses its work-level allowance; new agent
  budget defaults.
- `src/work/store.ts` — `reserveSession`, `blockIfOpen`, new budget tables and
  accounting; `LIMIT_BLOCK_REASON` becomes a one-time re-arm marker.
- `src/work/consumer.ts` — a spent budget files a request instead of a block.
- `src/work/reconciler.ts`, `src/work/recover.ts` — re-arm path.
- `src/work/projection.ts` — budget, requests and waiting works in the status
  surface.
- Existing work records and their `caps_json` must keep parsing.
