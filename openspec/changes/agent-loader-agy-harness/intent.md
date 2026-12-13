# agent-loader: add the agy (Antigravity CLI) harness

## Problem

`agent-loader` fails closed for any harness it does not list, so a roster agent cannot be started in the Antigravity CLI with a fresh identity.

## Change

- Accept `agy` as a harness: caller identity `clientId: agy`, `surfaceId: agy-<agent>`.
- Hand off to a local launcher at `<launch dir>/agy/agyia` with `AGENT_NAME` and `AGENT_IDENTITY_FILE` set, passing host arguments unchanged.

## Out of scope

- The launcher itself (it is machine-local, like the other harness launchers).
- Messaging for agy sessions.

## Check

`bun test scripts/identity-runtime/agent-loader`: the new dispatch test failed with exit 64 before the change and passes after it.
