# Intent: the order lane runs work for every agent with a GitHub App

## Problem
The order lane runs only the configured author agents. A claim made by any other colony agent is taken back at the next scan as "no longer in roster" (observed 16 times in one evening). Taking the claim back does not stop the agent's session, so the same issue can be worked twice.

## Desired outcome
Any colony agent with a GitHub App can be given lane work, so work keeps moving while individual agents come and go.

## Change
- The order worker rotates over the configured authors and then every other agent that has a GitHub App.
- The orchestrator and coda are left out by default; `ANIMA_WORK_ORDER_EXCLUDE` (comma separated) replaces that list.
- The number of orders running at once is unchanged (`ANIMA_WORK_ORDER_CONCURRENCY`, default 4), and so is the lane's model.
- An `assigned:` or `claimed:` label still holds an issue unless it names a configured author, so hand work stays hands-off.

## Constraints
At most the configured number of orders run at once, all on the lane's model. No new secrets or configuration edits are required.

## Consequence
A pull request opened by any lane agent, including from its own hand session, now gets a resolve-review order when it has requested changes or conflicts.

## Success criteria
- An agent with an App that is not a configured author can hold and finish an order; its pull request is verified against its App login.
- With many agents in rotation, no more than the configured number run at once.

## Non-goals
- No change to the claim command, to review dispatch, or to the model.
