## ADDED Requirements

### Requirement: Bounded declarative program with a read-only tool surface
The `anima_exec` tool SHALL accept a bounded JSON program (a list of steps, no evaluated source code) whose tool steps may call only the read-only tools `read`, `grep` and `glob`, only when those tools are also in the agent's `allowedTools`; the program SHALL bound the arguments as the provider actually sends them (the advertised object form, not only a string form), SHALL bound cumulative materialization before substitution, filtering or joining runs, SHALL bound saved-value and returned size, SHALL match lines with a bounded literal matcher rather than a regular-expression engine, and SHALL be cancellable.

#### Scenario: Program runs the multi-step task in one round
- **WHEN** an agent turn calls `anima_exec` with a program that reads several files, filters lines, and combines the kept lines
- **THEN** every step runs inside that one tool call and the provider is asked once for the tool round instead of once per tool call

#### Scenario: Explicit tool surface and bounds
- **WHEN** a step names a tool outside the read-only surface, or a step is not in the agent's `allowedTools`, or the program exceeds its step/size bound
- **THEN** the call fails closed with an `Error:` result and no unbounded work runs

#### Scenario: Cumulative expansion is refused, not truncated
- **WHEN** a program repeats or joins saved values past the materialization budget
- **THEN** the call fails closed with an `Error:` result before the expansion is built

#### Scenario: The matcher cannot backtrack
- **WHEN** `where` is text that a backtracking regular-expression engine would take exponential time on, such as `^(a+)+$`, and a saved line is thousands of characters long
- **THEN** the pick is a bounded literal scan that finishes in linear time, and no regular-expression engine runs over model-supplied input

### Requirement: Policy parity for every call inside a program
Each tool step SHALL execute through the same `executeTool` path, with the same agent, cwd, session and `ToolPolicy`, as a direct call, so path roots, read-only roots, secrets checks and violation logging apply unchanged.

#### Scenario: A denied path is denied inside a program
- **WHEN** a program step reads or greps a path that a direct call would be denied
- **THEN** the step result carries the same policy violation and the trace records the refused step

### Requirement: Structured result, trace and attribution
`anima_exec` SHALL return a structured value: the saved value named by the top-level `result` selector (else the last step's value), `ok` and the `refused` step indices, a trace of every step with its tool, whether it was allowed, and the result size, so review and cost accounting see each call. The saved values and the returned value SHALL be cut at the same documented cap, and a refused step SHALL save nothing, so a refusal's `Error: ...` text never becomes part of the returned result.

#### Scenario: Trace names every call
- **WHEN** a program runs N steps
- **THEN** the returned trace has one entry per step, including refused steps, and the entries carry the tool name and result length

#### Scenario: The requested saved value is returned
- **WHEN** a program sets `result` to the name of an earlier saved value that differs from the final step's value
- **THEN** the returned `result` is that saved value, not the final step's

#### Scenario: A refused step is flagged, not returned as data
- **WHEN** a step's call is refused, and a later step picks, joins or names that step's saved value
- **THEN** the result carries `ok: false` and the refused step's index, the refusal text stays only in the trace, and the refused step's saved value does not exist

#### Scenario: One documented output cap
- **WHEN** the returned saved value is longer than the cap
- **THEN** it is cut at the same cap that applies to every saved value

### Requirement: Off by default; unchanged loops when disabled
`anima_exec` SHALL be offered only when the agent lists it in `allowedTools`, and SHALL refuse to run when it is not listed; with the feature off, tool definitions and the existing loops are unchanged.

#### Scenario: Feature off
- **WHEN** `anima_exec` is not in the agent's `allowedTools`
- **THEN** `buildToolDefinitions` does not offer it and a direct `anima_exec` call is refused
