## ADDED Requirements

### Requirement: Orders belong to exactly one lane by kind
The queue SHALL define two lanes: `work` holds kinds `implement` and `resolve-review`; `review` holds kind `review`. Every kind belongs to exactly one lane, and an unknown lane is refused with a `RangeError` rather than treated as "all".

#### Scenario: LN-1 Lane of a kind
- **WHEN** `laneOfKind` is asked for each valid kind and `kindsOfLane` for each lane
- **THEN** `implement` and `resolve-review` map to `work`, `review` maps to `review`, each kind appears in exactly one lane (= 1), and `kindsOfLane("work")` contains `implement` and `resolve-review` and not `review`

#### Scenario: LN-2 Unknown lane is refused
- **WHEN** a pull, claim, list or runner is given a lane that is not `work` or `review`
- **THEN** it throws a `RangeError` (is a RangeError) and no order changes state

### Requirement: A pull only returns orders of its lane
`pullAndClaim(agent, lane)` SHALL return only open orders whose kind belongs to `lane`, preferring orders assigned to the agent, then priority, then age, and SHALL default the lane to `work` when it is omitted so that a caller that does not name a lane can never receive a review order.

#### Scenario: LN-3 Work pull never returns a review order
- **WHEN** the queue holds an open `review` order with a higher priority than every open `implement` and `resolve-review` order and a worker pulls with the work lane or with no lane
- **THEN** the returned order has kind != `review`, and the review order stays `open` and unassigned

#### Scenario: LN-4 Review pull never returns a work order
- **WHEN** the queue holds open `implement` and `resolve-review` orders and no `review` order and a worker pulls with the review lane
- **THEN** the result is null (= null) and no order changes state; with one open `review` order the review pull returns exactly that order and marks it `claimed`

#### Scenario: LN-5 Assignment and ordering are kept inside the lane
- **WHEN** two work-lane orders are open, one unassigned with higher priority and one assigned to the pulling agent
- **THEN** the assigned order is returned first, and an order assigned to another agent is never returned

### Requirement: Claim by id can be fenced to a lane
`claim(orderId, agent, lane?)` SHALL refuse with reason `wrong-lane` when a lane is given and the order's kind belongs to another lane, without changing the order. When no lane is given, the explicit id is trusted as before.

#### Scenario: LN-6 Wrong-lane claim is refused
- **WHEN** an agent claims a `review` order with lane `work`, or an `implement` order with lane `review`
- **THEN** the result is `{ ok: false, reason: "wrong-lane" }` (= wrong-lane) and the order is still `open`; claiming with the matching lane, or with no lane, succeeds

### Requirement: Listing and statistics are reported per lane
`list` SHALL accept a `lane` filter and `stats()` SHALL report `lanes.work` and `lanes.review`, each with state counts and the oldest active order, while keeping the existing totals unchanged.

#### Scenario: LN-7 Per-lane list and stats
- **WHEN** the queue holds open and done orders of all three kinds
- **THEN** `list({ lane: "review" })` contains only `review` orders, `stats().lanes.work.counts.open` equals the number of open `implement` plus `resolve-review` orders, `stats().lanes.review.counts.open` equals the number of open `review` orders, and `stats().total` equals the sum of both lanes' totals

### Requirement: The worker tick and the CLI name their lane
`runNextWorkOrder` SHALL pull with `deps.lane` (default `work`), and `anima work orders pull|claim|list|stats` SHALL accept `--lane work|review`; `pull` without `--lane` uses the work lane and says so, and an invalid `--lane` is a usage error.

#### Scenario: LN-8 Runner and CLI honor the lane
- **WHEN** `runNextWorkOrder` runs with the default lane while a higher-priority `review` order is open, and the CLI is run with `pull --lane review`, `list --lane review`, `stats` and `pull --lane bogus`
- **THEN** the runner executes only a work-lane order (and returns `empty` when there is none), the review pull claims only the `review` order, the list output contains only review orders, the stats text contains `work:` and `review:`, and the bogus lane throws a usage error (matches /lane/)
