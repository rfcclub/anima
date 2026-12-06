# Intent: work-lane-agent-budget

Issue: rfcclub/anima#776

Generated from the approved issue. The issue is the intent of record; its edit history is on GitHub.

# Intent: work-lane-agent-budget

## Raw Request

The owner, 2026-12-05, after reviewing why approved work was standing still: there is no budget for a piece of
work. An agent is granted a budget to run; when the work is not finished, the agent requests more budget and
carries on. The current lane has this the wrong way round.

## Problem

The work lane gives every work record its own finite allowance and ends the work when that allowance is gone:

- `WorkCaps` (`src/work/config.ts`) carries `maxSessions` and `workWallMs` per work, fixed when the work is
  created.
- `reserveSession` (`src/work/store.ts`) blocks the work when its sessions or its running time are used up.
- A blocked work is final for its approved issue digest (`createWork`), and the reconciler looks again only at
  some block reasons. The approved issue therefore stays open and approved while nothing will ever pick it up.
- Agents with nothing left to claim sit idle although approved work is unfinished. Raising caps by hand, per
  work, is the only way back.

What a limit is meant to protect is how much an agent consumes. How much a task needs is not known in
advance, and running out of a per-task number says nothing about whether the task can still be finished.

## Desired Outcome

- Budget is granted to an agent so that it can run. A work record carries no session-count or total-time
  allowance, and spending budget never changes a work's state to `blocked`.
- When an agent's budget is spent and its work is not finished, the agent files a budget request: what has been
  done (commits, pull request state), what is left, and how much more it asks for. Its works wait in a
  non-terminal state.
- A grant lets the agent continue from the last handoff without any further command. A request that shows
  progress since the previous grant is granted automatically up to a ceiling; a request without progress, or
  above the ceiling, goes to a person to decide. An agent never grants its own budget.
- A refused or unanswered request leaves the works waiting and listed with the reason. It is not terminal.
- The length of one session stays bounded. At that bound the host keeps the progress (commit and handoff
  note) and a later session continues.
- A work ends only for reasons about the work: its pull request is merged or closed, the approved issue changes
  or closes, an operator stops it, or a safety check on its tree or evidence fails.
- Works blocked today only because a per-work allowance ran out become eligible again, with or without a pull
  request, after the existing recovery tree checks. A work whose tree fails them is listed, not forced.
- Each agent's remaining budget, open requests and waiting works are visible.

## Users / Actors

- The owner, who sets budgets and expects approved work to finish without raising caps by hand.
- Author agents that carry works.
- The work consumer, the dispatcher, the reconciler and the work store.

## Proposed Direction

1. Move the allowance from `WorkCaps` to a budget held by the agent, with a default grant in configuration.
   Keep `sessionWallMs` and `maxIterationsPerSession` as the bounds of one session.
2. Account execution per agent in the work store and check it atomically when a session is reserved. A refusal
   releases the job for later instead of blocking the work.
3. Add a budget request record with its evidence, an automatic grant rule (progress since the last grant,
   ceiling), and an approval path for the rest.
4. Treat existing allowance blocks as re-armable under the new rule, once, behind the recovery tree checks.
5. Report budgets and requests in the work status surface and notify on a request that needs a person.

## Non-goals

- Money budgets, warnings and model downgrade per agent (#30). The allowance here should leave room for it.
- Moving a work to another author because its author is out of budget.
- Changing how pull requests are reviewed, approved or merged.

## Constraints

- No run is unbounded: one session is bounded in time, and an agent cannot spend more than it has been granted.
- Grants are recorded with who granted them. The requesting agent is never the granter.
- An unproven or untrusted session stop never re-arms a work.
- Existing work records must stay readable; the store migration is covered by tests.
- Host publish checks apply unchanged to every commit made at a session bound.
- An issue or a work never carries a budget. It may carry an estimate (how much effort the task is expected to need); an estimate is shown to the person deciding a budget request and is never a limit, a block reason or a ground for refusing a session.

## Success criteria

- WHEN a work has run more sessions or more time than today's per-work limits and its agent still has budget
  THEN the next session is reserved and the work is not blocked.
- WHEN an agent's budget is spent and a work is unfinished THEN one budget request with its evidence is filed,
  the work stays non-terminal, and another agent with budget keeps running.
- WHEN the request shows progress since the previous grant and is within the ceiling THEN it is granted and the
  work continues from its handoff without an operator command.
- WHEN the request shows no progress or exceeds the ceiling THEN no session is reserved until a person grants
  it, and that person is notified once.
- WHEN a work was blocked only for sessions or time and its tree passes the recovery checks THEN it is eligible
  again without an operator command.
- WHEN a session reaches its time bound with uncommitted changes that pass the publish checks THEN they are
  committed with a handoff note and the next session starts from that commit.

## Decisions taken as defaults (configurable)

- The unit of a grant is session execution time. The default grant is five hours.
- A request with progress since the previous grant is granted automatically, at most three times in a row.
- After that, or without progress, the orchestrating agent may grant twice; anything beyond goes to the owner.
- Moving a waiting work to another author is out of scope here.
- This builds on the open-pull-request rule (#712) and starts after it is merged, because both change how a
  session is reserved.

## Intent Approval

Status: APPROVED

Date: 2026-12-06
