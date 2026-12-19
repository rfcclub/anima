## ADDED Requirements

### Requirement: One script, many gated tool calls
The `exec` tool SHALL run one short TypeScript script in an isolated guest that reaches only the tools the
session grants, and SHALL run every nested call through the same direct tool path (same agent, cwd, session,
policy, approval and refusals) a direct call takes. Each nested call SHALL be recorded in the audit/event log
with its parent script, and the whole run SHALL return one structured result.

#### Scenario: several calls in one exec are gated, logged and returned structured
- **WHEN** a script calls several granted tools, including with `Promise.all`
- **THEN** each call runs the direct path, appears in the returned call trace and is recorded against its parent
  script, and the script's returned value is one structured result

#### Scenario: a tool the session does not grant is refused
- **WHEN** a script calls a tool that was not granted for this session
- **THEN** the run fails closed and no un-granted call runs

### Requirement: A type error is reported before any tool runs
The script SHALL be type-checked against the granted tool signatures before the guest starts, so a type or
argument-type error is reported with nothing having run.

#### Scenario: a type error costs no side effect
- **WHEN** the script has a type error, or calls a granted tool with the wrong argument type
- **THEN** the run reports the type error and no tool call runs

### Requirement: Hard deadline, output cap and cancellation with partial output
The run SHALL enforce a wall deadline, an output cap, an inner-call cap and cancellation. When it stops early the
output produced so far (console logs and the calls already made) SHALL still be returned.

#### Scenario: a deadline keeps the partial result
- **WHEN** a script exceeds its deadline
- **THEN** the guest is stopped and the logs and calls made so far are returned with `stopped: "timeout"`

### Requirement: The guest fails closed outside granted tools
The guest SHALL have no ambient file, network, process, timer or dynamic-code access; the only way out is the
granted functions.

#### Scenario: an escape attempt fails closed
- **WHEN** a script tries to reach the filesystem, network or a process outside granted tools
- **THEN** it fails closed and reaches nothing

### Requirement: Off by default and runtime-gated
`exec` SHALL be offered only when the operator enables it and this runtime can host it (Bun 1.4+, the guest entry,
and the TypeScript compiler present); otherwise the tool list is unchanged and a direct call is refused.

#### Scenario: disabled or unsupported hosts see no change
- **WHEN** the operator has not enabled the tool, or the runtime cannot host it
- **THEN** the tool list is unchanged and a direct `exec` call is refused

### Requirement: Measure the change in model turns and tokens
A fixed task set SHALL be runnable with and without `exec`, reporting the change in model rounds and context
characters (tokens only when a planner reports usage), with a hidden behavioural check per task so a cheaper arm
that does not finish the task is visible.

#### Scenario: the paired benchmark reports the deltas
- **WHEN** the fixed task set runs on both arms with the same decisions
- **THEN** the report names rounds, context characters and pass rate per arm and the paired per-task deltas
