# Design: agent-held budget for the work lane

## Current shape (what the code does today)

- `WorkCaps` (`src/work/config.ts`) carries `maxSessions` and `workWallMs` per work, frozen into `caps_json` at `createWork`.
- `reserveSession` (`src/work/store.ts:562`) refuses and **blocks the work** when `sessionsUsed >= maxSessions` (start-work) or the remaining wall is `<= 0`. Once a PR is recorded only `sessionWallMs` + the no-progress rule bound it (#712).
- `charge` (`store.ts:678`) adds iterations and exec time to the work row.
- `LIMIT_BLOCK_REASON` (`store.ts:265`) matches the two allowance block reasons; the reconciler's `mayLift`/`rearmBlocked` path and `checkRecoveryCheckpoint` (`recover.ts`) already re-arm such blocks behind the recovery tree checks, but only for a work with an open PR and a standing review change.
- A blocked work is final for its digest (`createWork`); the approved issue stays open with nothing to pick it up.

## New shape

### 1. Budget lives on the agent

New table `agent_budgets`:

```sql
CREATE TABLE agent_budgets (
  agent TEXT PRIMARY KEY,
  remaining_ms INTEGER NOT NULL,
  granted_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE agent_budget_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  ms INTEGER NOT NULL,
  granted_by TEXT NOT NULL,   -- the granting identity, never the requesting agent
  reason TEXT NOT NULL,       -- 'default' | 'auto:progress' | 'manual:<actor>'
  created_at TEXT NOT NULL
);
```

- The unit is session execution time in ms (the issue's chosen default: a grant is five hours). One grant per agent on first reserve seeds the default.
- `reserveSession` checks the agent's `remaining_ms` atomically inside the existing transaction instead of the work's `sessionsUsed`/`execMsUsed`. A refusal returns `{ ok: false, reason: "budget" }` and **does not call `blockIfOpen`**; the work stays `queued`/`checkpointed`.
- `charge` keeps updating the work row (it is telemetry now, not an allowance) and additionally decrements `agent_budgets.remaining_ms` by the session's `execMs`.
- The per-work session count and wall checks are removed from `reserveSession`. `sessionWallMs` and `maxIterationsPerSession` stay as the one-session bounds. The #712 revise no-progress rule stays untouched.

### 2. A spent budget files a request

New table `agent_budget_requests`:

```sql
CREATE TABLE agent_budget_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  work_id TEXT NOT NULL,     -- the work that was being reserved when budget ran out
  done TEXT NOT NULL,        -- commits and PR state at request time
  remaining TEXT NOT NULL,   -- what is left to do
  asked_ms INTEGER NOT NULL,
  status TEXT NOT NULL,      -- 'open' | 'granted' | 'refused'
  decision_by TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
```

- When a reserve refuses for `budget`, the consumer writes exactly one open request (idempotent on agent + open status) and returns the work to a waiting state. The work is **not** blocked; its `blocked_reason` stays null and the request is the listed reason in the status surface.
- Another agent's works are unaffected: budget is per agent, reserve is per work.

### 3. Grant rules (the issue's defaults, configurable)

- Progress = a new commit on the work branch or a new PR head since the previous grant's timestamp. Read from the work row and the store's events, not from the request text.
- A request with progress, within the ceiling (default: the same five hours), granted automatically, at most three times in a row. After that the orchestrating agent may grant twice; beyond that the owner decides. No path lets the requesting agent grant its own request — `grant(agent, by)` refuses when `by === agent` or when `by` is not in the allowed granter set.
- A refused or unanswered request leaves the works waiting and listed; the request stays visible with its status. Nothing terminal.
- A grant wakes the waiting work through the existing revise/start-work enqueue, continuing from the last handoff commit — no operator command.

### 4. Legacy allowance blocks under the new rule

Probing the code corrected the premise this section first carried. A work blocked for an allowance **without** a
pull request already has a proven, tree-checked resume path: `continueAfterLimit` (used by `recoverCheckpointedWork`
in `src/mesh-jobs/pipeline.ts`). What actually keeps such a work blocked is that path's gate on
`caps.maxContinuations` — a counter from the per-work allowance model this change removes. A work that spent its
two continuations stays blocked for good even though its agent has budget.

- `continuationDecision` no longer counts continuations against `maxContinuations`. A continuation is refused when
  the work's agent has no spendable budget, and when the same session already received one (unchanged).
- `caps` still accrue on each continuation; they are telemetry now and gate nothing.
- The existing `rearmBlocked` path for a blocked work **with** a pull request and a standing review change is
  untouched (#712).
- The tree gates are unchanged: `continueAfterLimit` keeps its trusted, proven, uninterrupted stop requirement and
  the checkpoint/session/generation checks. An unproven stop still resumes nothing.
- `maxContinuations` stays in `WorkCaps` so stored records keep parsing; it no longer bounds anything.

### 5. Records, config and reporting

- Existing `caps_json` keeps parsing: `parseStoredCaps` still accepts `maxSessions`/`workWallMs` (they are stored telemetry), and `checkCaps` stops requiring `sessionWallMs <= workWallMs`. The new `WorkCaps` interface keeps the fields optional-legacy but they no longer gate anything. Migration adds the two tables; no rewrite of `works`.
- `loadWorkConfig` gains `budget: { defaultGrantMs, ceilingMs, autoGrantsInARow, orchestratorGrants }` with validated positive integers.
- `projection.ts` reports per agent: remaining budget, open requests, waiting works. An estimate on an issue/work is displayed in the request view only — never a cap, never a block reason.

## Test strategy

- RED first in `__tests__/work/`: `agent-budget.test.ts` (reserve/charge/refusal never blocks; atomicity under two reservers), `budget-request.test.ts` (one open request per agent, evidence recorded, grant rules incl. self-grant refusal and the 3-in-a-row ceiling), `rearm-allowance.test.ts` (no-PR allowance block re-arms once behind the tree checks; failing tree listed; second attempt refused), `caps-compat.test.ts` (old `caps_json` parses; `sessionWallMs > workWallMs` no longer throws).
- Existing suites that pin the old behavior — `caps.test.ts`, `limit-continuation.test.ts`, `handoff-on-limit.test.ts`, reconciler/consumer tests — are updated to the new rule where they assert a block on allowance; every other assertion must hold unchanged.
- `bun test __tests__/work/` green; `npx tsc --noEmit` clean.

## Not in this change

- Money budgets, warnings, model downgrade per agent (#30).
- Moving a waiting work to another author.
- Review/approval/merge flow changes.
