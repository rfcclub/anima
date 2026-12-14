## ADDED Requirements

### Requirement: Unified report latch across backends
`PairController` SHALL deliver worker reports from any pluggable `PairBackend` through a single inbox/latch interface while enforcing at most one active writer and one unresolved assignment at a time.

#### Scenario: Pluggable backends share one inbox latch
- **WHEN** Main dispatches tasks on either a custom backend or the `low` backend
- **THEN** reports arrive via the single controller inbox/latch and concurrent dispatches while running or unresolved are rejected

### Requirement: Review gate and revision continuity
When Main requests changes (`revise`) or answers a worker question (`answer`), the controller SHALL resume the same persistent worker conversation (`--session <id>`); `approve` SHALL verify the host-computed `checkpointHash` before releasing the assignment.

#### Scenario: Revise continues same worker session
- **WHEN** Main calls `decide` with `revise` after inspecting a report
- **THEN** the backend receives the same worker `sessionId` (`--session <id>`) and `approve` checks the matching `checkpointHash`

### Requirement: Ordered provider fallback and announcement
When a provider stops on quota or rate limit, the controller SHALL select the next configured ordered fallback, announce the provider/model switch, and resume the step (starting a fresh conversation with explicit notice if switching backends).

#### Scenario: Quota stop triggers next ordered fallback
- **WHEN** the active provider terminates due to quota or rate limit
- **THEN** the next fallback in order executes the step, an announcement identifies the transition, and cross-backend fallback starts a fresh session with notice

### Requirement: Liveness watchdog, steering, and host verification
The controller SHALL monitor worker activity with a watchdog, mark stalled workers and offer `steer` or `abort`, isolate worker environments from host secrets, and verify Git commits, protected paths, and configured checks directly on the host rather than trusting worker claims.

#### Scenario: Stalled worker alert and host evidence
- **WHEN** a worker stops producing activity past the stall threshold or claims completion
- **THEN** the watchdog marks it stalled with steer/abort actions, and host verification independently inspects commits, `--protect` paths, and host checks

### Requirement: low backend exit codes, protect, and secret filtering
The `low` backend SHALL pass `--serve`/`--send --json`/`--session`/`--protect`, support `/steer`/`/abort`/`/status`, strip unspecified secrets from child env, and map exit codes 0 (`done`), 1 (`not_verified`), 3 (`error`), 4 (`question`), and 5 (`stopped_short`).

#### Scenario: Fake low CLI exit mapping and isolation
- **WHEN** tests invoke the `low` backend against a fake `low` script across exit codes 0, 1, 3, 4, and 5
- **THEN** each report state matches the documented mapping, `--protect` flags are forwarded, and unpassed host secrets are absent from child `env`
