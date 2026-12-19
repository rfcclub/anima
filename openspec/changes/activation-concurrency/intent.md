# Intent: activation-concurrency

## Raw Request

Remove the daily activation ceiling; mesh messages stop being handled once it is used up.

## Problem

The activation broker refuses to start an agent session after a fixed number of activations per day, for the colony
and per agent. Once the ceiling is reached, delivered requests stay open and nothing reads them until the next day,
and nothing reports it. The ceiling is also the only thing that paces the broker: without it, a backlog would start
all at once.

## Repro steps

1. Run the activation layer in gate mode until the daily ceiling is used up.
2. Send a mesh request to an agent.

## Expected

The request is handled as soon as the agent is free.

## Actual

The request stays open until the ceiling resets.

## Environment

The activation layer on the current default branch.

## Desired Outcome

No daily ceiling, and a backlog drains at a bounded pace.

## Success Criteria

- SC-1: the budget ledger records spending and refuses nothing for a daily total.
- SC-2: at most four mesh sessions run at once, and one agent never runs two.
- SC-3: every finished session starts the next waiting one until the queue is empty.
- SC-4: reflection claims are not held back by the mesh session limit.

## Non-goals

- No change to which requests are accepted, their order of priority, or retries.
