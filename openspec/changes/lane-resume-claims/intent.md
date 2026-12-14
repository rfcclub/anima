# Intent: lane-resume-claims

## Raw Request
After several restarts in one evening the order lane ran half its slots: the orders it had been working on stayed "claimed" with no session behind them.

## Problem
A lane claim is renewed by the running session. When the process restarts, nothing renews it and nothing resumes it: the order waits for the stale-claim timeout (the session limit plus a margin, about three hours), and a second timeout drops it.

## Repro steps
1. Run the order lane until it has orders in progress.
2. Restart the service.
3. Read the work orders table a few minutes later.

## Expected
The unfinished orders are picked up again.

## Actual
They stay "claimed" with an unchanged claim time and no session, until the stale-claim timeout.

## Environment
ANIMA order lane, `orderMode` active, current master.

## Desired outcome
After a restart the lane takes its own unfinished claims back within minutes.

## Change
A claim made by the lane records which lane process holds it. Each pass, claims of another lane process that have not been renewed for 90 seconds go back to open, with the same assignee and without counting a reclaim.

## Constraints
A claim taken by hand has no heartbeat and must not be affected.

## Success Criteria
- A lane claim left by an earlier process is open again about 90 seconds after its last renewal and is run.
- Hand claims, this process's claims and claims still being renewed are untouched.

## Non-goals
Claims made before this change carry no mark and still wait for the stale timeout once.
