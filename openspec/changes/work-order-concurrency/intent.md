# Intent: work order worker runs several orders at once

Status: APPROVED
Approved by: owner (rfcclub/anima#935, follow-up)
Date: 2026-12-13

## Problem
The pull-based order worker walks the agents one after another and waits for each session to finish before it
looks at the next agent. One long session (more than an hour on a review-resolution order) holds the whole queue
while the model plan has room for four sessions: on 2026-12-13 one order ran while 48 resolve-review and 22 implement
orders waited and three plan slots were idle.

## Outcome
Up to N agents (default 4) run an order at the same time, each agent at most one. A slot freed by a finished order
is refilled at once. Priority order, lanes and assignment rules do not change.

## Non-goals
Per-repo limits, provider quota awareness, changing the claim order, the review lane worker.
