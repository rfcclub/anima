# Intent: fallback-error-text

## Raw Request
The order lane kept falling back to the second model and nobody could say why.

## Problem
A fallback is logged with its error code only. An overload, a concurrency limit and an outage all read SERVER_ERROR.

## Change
What the provider said is written to its own file, provider-errors.log: one line, at most 300 characters, endpoints and secrets removed. The file is capped at 1 MB and keeps one previous file, so at most 2 MB are on disk. The server log keeps its short line, and the order lane line now names the provider.

## Constraints
Logging must not add to disk wear or fail a turn.

## Success Criteria
After a fallback provider-errors.log shows the provider's message and never holds more than 2 MB.

## Non-goals
No change to when a fallback happens.
