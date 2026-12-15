# order-lane

## MODIFIED Requirements

### Requirement: Order completion is verified against GitHub

#### Scenario: pull request opened by a GitHub App
- **WHEN** the open pull request list names the author `app/<slug>`
- **THEN** it is matched against the configured actor `<slug>[bot]`

### Requirement: An order tree sees the upstream base

#### Scenario: fetch with a working-clone source
- **WHEN** the order author runs `git fetch origin` in the tree
- **THEN** `origin/<base>` is still the upstream base

#### Scenario: reused tree
- **WHEN** an order is prepared again after the base moved
- **THEN** `origin/<base>` in its tree is the new base

#### Scenario: conflicting pull request
- **WHEN** a resolve-review order is for a pull request that conflicts with its base
- **THEN** its prompt says so and names the branch to merge
