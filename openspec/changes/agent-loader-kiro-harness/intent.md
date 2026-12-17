# agent-loader: add the kiro harness

## Problem

`agent-loader` fails closed for any harness it does not list, so a roster agent cannot be started in the Kiro CLI with its identity. Kiro takes a custom agent from `~/.kiro/agents/<name>.json` (global) or `.kiro/agents/` (project), whose `prompt` field accepts a `file://` URI, and a session starts with `kiro-cli --agent <name>`. This is the same shape as the agy launcher: write the identity into a named agent file, then start the harness with that agent.

## Change

- Accept `kiro` as a harness on both platforms: caller identity `clientId: kiro`, `surfaceId: kiro-<agent>`.
- Hand off to `<launch dir>/kiro/kiroia` (POSIX) or `<launch dir>/kiro/kiroia.cmd` (Windows) with `AGENT_NAME` and `AGENT_IDENTITY_FILE` set, passing host arguments unchanged.
- Ship the launchers: `scripts/identity-runtime/launchers/kiro/kiroia` and `scripts/identity-runtime/launchers/win32/kiro/kiroia.cmd`. Each writes the agent file for `AGENT_NAME` from the prepared identity (rewritten on every launch, written atomically through a same-directory temp file and a rename), sets `prompt` to the identity's `file://` URI, then starts `kiro-cli --agent <name>` with the remaining arguments and exits with its exit code.
- Both launchers fail closed: a missing, empty or unsafe `AGENT_NAME`, or a missing, unreadable or empty `AGENT_IDENTITY_FILE`, exits non-zero without writing a file or starting Kiro.

## Constraints

- Kiro keeps its own login and settings: no launcher reads or prints a credential, and no key, token or user path is in the repository.
- The launcher binary and agent directory are overridable (`KIROIA_BIN`, `KIROIA_AGENTS_DIR`) so a test can use a stub.

## Out of scope

- Tool permissions and hooks inside the Kiro agent file (follow-up).
- A Kiro-specific projection format.

## Check

`bun test scripts/identity-runtime/agent-loader-kiro.test.ts`: the new tests failed before the change (missing harness entry and launcher files) and pass after it, using a stub `kiro-cli` and asserting the argv and the agent file content. The `kiroia.cmd` runtime cases run only on Windows; its static checks run everywhere.
