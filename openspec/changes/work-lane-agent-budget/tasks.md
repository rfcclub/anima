# Tasks: agent-held budget for the work lane

Every task is RED first: the test fails on the current code for the stated reason,
then the smallest production change makes it pass.

## Task 1: Budget moves to the agent

**Test:** `__tests__/work/agent-budget.test.ts`

- [x] RED: a work at `sessionsUsed === maxSessions` still reserves a session when
      its agent has budget; the work is not `blocked`. Fails today because
      `reserveSession` blocks on `sessionsUsed >= maxSessions`.
- [x] RED: a work past `workWallMs` still reserves when the agent has budget.
      Fails today on the `remaining <= 0` branch.
- [x] RED: charging a session decrements `agent_budgets.remaining_ms` by its
      `execMs` and never sets `state = 'blocked'`.
- [x] RED: two reservers racing on the same agent cannot both spend the last
      grant — one reserves, one gets `{ ok: false, reason: "budget" }`, and the
      work stays in a resumable state.
- [x] Implement: `agent_budgets` + `agent_budget_grants` tables in `migrate`;
      `reserveSession` checks the agent row instead of the work's counters and
      returns `reason: "budget"` without calling `blockIfOpen`; `charge`
      decrements the agent row.

## Task 2: A spent budget files one request

**Test:** `__tests__/work/budget-request.test.ts`

- [x] RED: a `budget` refusal records exactly one open request for that agent
      and work, carrying `done`, `remaining` and `asked_ms`; a second refusal
      while it is open records nothing new.
- [x] RED: the work stays non-terminal (`queued`/`checkpointed`) and
      `blocked_reason` stays null after the refusal.
- [x] RED: another agent with budget still reserves and runs its own work while
      the first agent's request is open.
- [x] Implement: `agent_budget_requests` table; the consumer writes the request
      on a `budget` refusal instead of blocking.

## Task 3: Grant rules

**Test:** `__tests__/work/budget-grant.test.ts`

- [x] RED: a request with progress since the previous grant and within the
      ceiling is granted automatically and the waiting work is enqueued without
      an operator command.
- [x] RED: a request with no progress, or above the ceiling, reserves nothing
      until a person grants it, and the person is notified exactly once.
- [x] RED: `grant(agent, by)` refuses when `by === agent`, and refuses a granter
      outside the allowed set.
- [x] RED: automatic grants stop after the configured number in a row and the
      next one requires a person.
- [x] RED: a refused or unanswered request leaves works waiting and listed; no
      work becomes terminal.
- [x] Implement: `grant()`, the progress read (new branch commit or new PR head
      since the previous grant), the ceiling and consecutive-grant counter, and
      the one-time notification.

## Task 4: Allowance blocks re-arm once

**Test:** `__tests__/work/rearm-allowance.test.ts`

- [x] RED: a work blocked only for `LIMIT_BLOCK_REASON` **without** a pull
      request becomes eligible again when its tree passes
      `checkRecoveryCheckpoint`. Fails today because `rearmBlocked` returns early
      without an open PR.
- [x] RED: the same work is not re-armed twice — a `re-armed-budget` event
      blocks the second attempt.
- [x] RED: a work whose tree fails the checks is listed with the failing check
      and not made eligible.
- [x] RED: an unproven stop re-arms nothing.
- [x] Implement: extend the re-arm path to a no-PR allowance block, behind the
      existing lock and checkpoint gates, with the one-time event.

## Task 5: Records, config, reporting

**Test:** `__tests__/work/caps-compat.test.ts`, `__tests__/work/budget-projection.test.ts`

- [x] RED: an existing `caps_json` written before this change parses without
      error.
- [x] RED: `sessionWallMs > workWallMs` no longer throws.
- [x] RED: `loadWorkConfig` accepts and validates
      `budget: { defaultGrantMs, ceilingMs, autoGrantsInARow, orchestratorGrants }`
      and rejects non-positive or non-integer values.
- [x] RED: the projection reports each agent's remaining budget, open requests
      and waiting works.
- [x] RED: an effort estimate on an issue or work is never a cap, never a block
      reason, and never grounds a refusal.
- [x] Implement: relax `checkCaps` to the new shape, add the validated budget
      config, extend the projection.

## Task 6: Existing behavior holds

- [x] Update only the assertions that pin a block on a per-work allowance:
      `__tests__/work/caps.test.ts`, `caps-through-runtime.test.ts`,
      `limit-continuation.test.ts`, `handoff-on-limit.test.ts`, and any
      reconciler/consumer test that expects `sessions exhausted` or
      `execution time limit reached`.
- [x] Every other assertion stays unchanged: #712's no-progress revise rule, the
      six-GET session bound, handoff notes, publish checks, recovery gates.
- [x] `npx tsc --noEmit -p tsconfig.json` clean.
      `bun test __tests__/work/` on this host: **1327 pass, 2 skip, 134 fail — every failure reproduced on the
      untouched base `028d6a9b` before any of this change's edits** (missing `sandbox-exec`; same 134 fail there,
      set-identical). Not green here because the host cannot run the sandbox suite, not because of this change.
- [x] Recorded: commands `bun test __tests__/work/`, `npx tsc --noEmit -p tsconfig.json`; outcomes above; the
      diff hash is each commit in this branch's history. `orca gate-code work-lane-agent-budget` was **not** run —
      it needs the change's own work tree with `sandbox-exec` and is the next step for whoever merges.
