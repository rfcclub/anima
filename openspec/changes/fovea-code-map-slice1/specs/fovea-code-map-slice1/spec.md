## ADDED Requirements

### Requirement: Sandboxed fovea CLI execution with strict validation and caps
The `runFovea` runner SHALL execute only an explicitly configured executable path inside the existing work sandbox with `writableRoots` limited to `tmp`, `allowNetwork: false`, `TMPDIR` set to `tmp`, enforced output/wall-time bounds (with verified cessation), advisory memory/file env hints, strict argument validation, and untrusted-output framing on both success and nonzero exits.

#### Scenario: Sandboxed execution with caps and untrusted framing
- **WHEN** `runFovea` runs `sketch`, `focus`, or `impact` with a configured binary
- **THEN** it invokes `sandboxCommand` with `writableRoots: [tmp]` and `allowNetwork: false`, sets `TMPDIR` to `tmp` with advisory memory/file hints, enforces the captured output cap, and frames both success and nonzero-exit output as untrusted text with closing markers escaped

#### Scenario: Fail closed on invalid inputs or absent binary
- **WHEN** the binary is missing or non-absolute, or `action`, `query`, `base`, or `tokens` fails validation
- **THEN** `runFovea` returns an `Error:` without spawning any child process

#### Scenario: Stop child on wall timeout
- **WHEN** a `fovea` invocation exceeds its configured wall timeout
- **THEN** cessation proof is checked with a bounded wait; proven stops return a timeout-and-stopped error, while unproven or failed stops return an explicit unproven error and keep the handle active

### Requirement: Opt-in read-only code_map work tool
`createWorkTools` SHALL keep default tool definitions unchanged unless `codeMap.enabled` is explicitly `true`, and when enabled SHALL expose `code_map` routed through `runFovea`.

#### Scenario: Off by default and opt-in tool wiring
- **WHEN** `createWorkTools` is called without `codeMap.enabled: true`
- **THEN** `code_map` is absent from `definitions` and rejected as unknown; when enabled, `code_map` is offered and executes via `runFovea`
