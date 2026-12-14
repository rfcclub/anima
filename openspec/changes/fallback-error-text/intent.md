# Intent: fallback-error-text

## Raw Request
The order lane kept falling back to the second model and nobody could say why.

## Problem
A fallback is logged with its error code only. An overload, a concurrency limit and an outage all read SERVER_ERROR.

## Change
The three fallback log lines carry what the provider said: one line, at most 300 characters, endpoints and secrets removed. The order lane line also names the provider.

## Success Criteria
After a fallback the server log shows the provider's message.

## Non-goals
No change to when a fallback happens.
