## ADDED Requirements

### Requirement: Bounded declarative program with a read-only tool surface
The `anima_exec` tool SHALL accept a bounded JSON program (a list of steps, no evaluated source code) whose tool steps may call only the read-only tools `read`, `grep` and `glob`, only when those tools are also in the agent's `allowedTools`; the program SHALL be bounded in step count, program size, saved-value size and returned size, and SHALL be cancellable.

#### Scenario: Program runs the multi-step task in one round
- **WHEN** an agent turn calls `anima_exec` with a program that reads several files, filters lines, and combines the kept lines
- **THEN** every step runs inside that one tool call and the provider is asked once for the tool round instead of once per tool call

#### Scenario: Explicit tool surface and bounds
- **WHEN** a step names a tool outside the read-only surface, or a step is not in the agent's `allowedTools`, or the program exceeds its step/size bound
- **THEN** the call fails closed with an `Error:` result and no unbounded work runs

### Requirement: Policy parity for every call inside a program
Each tool step SHALL execute through the same `executeTool` path, with the same agent, cwd, session and `ToolPolicy`, as a direct call, so path roots, read-only roots, secrets checks and violation logging apply unchanged.

#### Scenario: A denied path is denied inside a program
- **WHEN** a program step reads or greps a path that a direct call would be denied
- **THEN** the step result carries the same policy violation and the trace records the refused step

### Requirement: Structured result, trace and attribution
`anima_exec` SHALL return a structured value: the program result, a trace of every step with its tool, whether it was allowed, and the result size, so review and cost accounting see each call.

#### Scenario: Trace names every call
- **WHEN** a program runs N steps
- **THEN** the returned trace has one entry per step, including refused steps, and the entries carry the tool name and result length

### Requirement: Off by default; unchanged loops when disabled
`anima_exec` SHALL be offered only when the agent lists it in `allowedTools`, and SHALL refuse to run when it is not listed; with the feature off, tool definitions and the existing loops are unchanged.

#### Scenario: Feature off
- **WHEN** `anima_exec` is not in the agent's `allowedTools`
- **THEN** `buildToolDefinitions` does not offer it and a direct `anima_exec` call is refused
