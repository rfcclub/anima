# Intent: no-agent-names

## Problem

Product source names agents in code, defaults, identifiers and file names. The public default branch therefore cannot be deployed as it is: the running service is built from a separate private line, and every merged change has to be carried across by hand. Changes that nobody carries across never run.

## Desired outcome

- Source knows no agent by name. Names live in the roster and per-agent configuration.
- Behaviour that depends on a particular agent is selected by a roster or room-config field that describes the capability.
- The default branch is deployed directly.

## This change

A test that fails when a source file outside `__tests__/no-agent-names.allowlist.json` contains a roster name, as a word or as an identifier segment, in its path or content. The allowlist is today's offenders. Follow-up changes remove files from it until it is empty.

## Follow-up changes

Issues #1268, #1269 and #1270 (channels and tools, narrative and evaluation, work lane), plus identity-runtime and memory adapters, and UI and scripts.

## Success criteria

1. A new source file that names a roster agent fails the test.
2. Ordinary words that contain a name (for example "delivery") do not fail it.
