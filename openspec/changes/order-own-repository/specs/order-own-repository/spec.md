## ADDED Requirements

### Requirement: An order tree is writable by its agent
The order workspace SHALL keep its Git directory inside the order root.

#### Scenario: commit and merge in the sandbox
- **WHEN** only the order directory is writable
- **THEN** the agent can commit and can merge the base branch in its tree

#### Scenario: publishing
- **WHEN** the publisher stages the order branch
- **THEN** it reads it from the order's Git directory and reports the tree's head

#### Scenario: continuation
- **WHEN** an order stops on a limit and a continuation order is prepared
- **THEN** the continuation tree starts from the saved commit

### Requirement: Host Git does not trust an order tree
Host Git commands on an order tree the agent has had SHALL run inside the write sandbox.

#### Scenario: a repository filter
- **WHEN** the order's Git configuration names a filter program
- **THEN** that program cannot write outside the order root during a host checkpoint
