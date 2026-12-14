## ADDED Requirements

### Requirement: The orchestrator writes one order through the shared write path
`anima work orders create` SHALL write exactly one order through `WorkOrderQueue.enqueue`, so the unique key, the
validation and the idempotency are the ones the scan and the migration already use.

#### Scenario: CR-1 create parses a work order and a review order
- **WHEN** `create` is given `--kind implement --repo <owner/repo> --issue <n>` with a note, an assignee and a priority
- **THEN** the parsed command carries those fields and no PR fields
- **WHEN** it is given `--kind resolve-review --repo <owner/repo> --pr <n> --head <sha> --round <n>`
- **THEN** the parsed command carries the PR number, the head and the round, and no issue

#### Scenario: CR-2 a malformed order is refused before a row is written
- **WHEN** `create` is given no kind, an unknown kind, no repo, a repo that is not `owner/name`, no target, an issue or
  PR below one, a `resolve-review` order with no head, a head with invalid characters, a priority that is not an
  integer, a negative round, or a stray positional argument
- **THEN** parsing throws and the queue is still empty

#### Scenario: CR-3 a created order is the order its agent pulls
- **WHEN** the orchestrator creates an `implement` order with a note, an assignee and a priority
- **THEN** the order is `open` with that note, assignee and priority, and the assigned agent's next pull returns it
  with the note intact

#### Scenario: CR-4 a repeated create writes no second order
- **WHEN** the same creation is run twice
- **THEN** the second result reports `created: false` and the first order's id, and one open order exists

#### Scenario: CR-5 the text form names the order and whether it already existed
- **WHEN** `create` succeeds without `--json`
- **THEN** the output starts with `created` and names the target and assignee, and a repeat starts with `exists`
- **WHEN** the created order targets a PR
- **THEN** the output names `#PR-<n>@<head>` and the assignee

#### Scenario: CR-6 an oversized note is refused, never truncated
- **WHEN** the note exceeds the handoff bound
- **THEN** the command throws and no order is written

#### Scenario: CR-7 an unassigned order still reaches a worker in its own lane
- **WHEN** the orchestrator creates an order with no assignee
- **THEN** an agent pulls it on its next pull, and a `review` order created with `--kind review` does not appear in the
  work lane

#### Scenario: CR-8 the usage text documents create
- **WHEN** `anima work orders` is run with no subcommand
- **THEN** the usage error text mentions `create`

## Acceptance criteria mapping

CR-1, CR-2: parsing and refusal at parse time. CR-3, CR-4, CR-5, CR-6: one open order, idempotent, text form, note
bound. CR-7: the unassigned order reaches a worker and a review order stays in its lane. CR-8: the usage text.
