## ADDED Requirements

### Requirement: Sandboxed fovea CLI execution with strict validation and caps
The `runFovea` runner SHALL execute only an explicitly configured executable path inside the existing work sandbox with `writableRoots` limited to `tmp`, `allowNetwork: false`, `TMPDIR` set to `tmp`, bounded memory/file/output/wall-time caps, strict argument validation, and untrusted-output framing.

#### Scenario: Sandboxed execution with caps and untrusted framing
- **WHEN** `runFovea` runs `sketch`, `focus`, or `impact` with a configured binary
- **THEN** it invokes `sandboxCommand` with `writableRoots: [tmp]` and `allowNetwork: false`, sets `TMPDIR` to `tmp` with memory/file caps, caps output length, and frames output as untrusted text

#### Scenario: Fail closed on invalid inputs or absent binary
- **WHEN** the binary is missing or non-absolute, or `action`, `query`, `base`, or `tokens` fails validation
- **THEN** `runFovea` returns an `Error:` without spawning any child process

#### Scenario: Stop child on wall timeout
- **WHEN** a `fovea` invocation exceeds its configured wall timeout
- **THEN** the supervised child process is stopped and a timeout `Error:` is returned

### Requirement: Opt-in read-only code_map work tool
`createWorkTools` SHALL keep default tool definitions unchanged unless `codeMap.enabled` is explicitly `true`, and when enabled SHALL expose `code_map` routed through `runFovea`.

#### Scenario: Off by default and opt-in tool wiring
- **WHEN** `createWorkTools` is called without `codeMap.enabled: true`
- **THEN** `code_map` is absent from `definitions` and rejected as unknown; when enabled, `code_map` is offered and executes via `runFovea`
