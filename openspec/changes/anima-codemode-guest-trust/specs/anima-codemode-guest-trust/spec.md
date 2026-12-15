# Spec: psychoscript qualification for the guest engine

## Requirement: every escape attempt is blocked for the expected reason

- WHEN the escape set runs against the pinned psychoscript with the standard granted tools
- THEN each attempt fails with its expected error, or returns its expected value
- AND each paired control through a granted function succeeds
- AND the report is proven.

## Requirement: failing for another reason is not a block

- WHEN an attempt fails with an error other than the expected one
- THEN it is reported `unproven` and the report is not proven.

## Requirement: a reach is detected

- WHEN the guest is granted `fetch` or `eval`
- THEN the matching attempts report `reached` and the report is not proven.

## Requirement: deadlines hold

- WHEN a program loops forever, or awaits a host call that ignores its abort signal
- THEN the run ends with `TimeoutExceeded` at about `timeoutMs`
- AND a host call that listens receives its abort signal.

## Requirement: known limits are pinned

- WHEN a program assigns to a built-in prototype
- THEN it succeeds in that run and the next run, another runtime and the host see untouched built-ins
- WHEN a program allocates without bound
- THEN only the deadline ends it
- WHEN a program runs a catastrophic regular expression
- THEN the host regains control within a generous bound.

## Requirement: the version and runtime are explicit

- WHEN the installed psychoscript differs from `QUALIFIED_VERSION`, or Bun is older than 1.4
- THEN the suite fails.
