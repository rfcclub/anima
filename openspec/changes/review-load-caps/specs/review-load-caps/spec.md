## ADDED Requirements

### Requirement: Cap the open reviews one pool reviewer holds
When a per-reviewer limit is configured, a reviewer in the main pool SHALL NOT be offered a new review job while it holds reviews on that many open pull requests. A held review is a review on the current head, a live claim, or a review job handed to it that is still open. Reviewers outside the pool SHALL NOT be counted and SHALL keep their current behavior.

#### Scenario: A reviewer at the limit is refused
- **WHEN** The per-reviewer limit is two and a pool reviewer already holds reviews on two open pull requests
- **THEN** A new review job does not offer a slot to that reviewer

#### Scenario: A reviewer is eligible again after a pull request closes
- **WHEN** One of the two pull requests the reviewer held closes or merges
- **THEN** The next poll offers the reviewer a new review job again

### Requirement: Cap the pool reviewers on one pull request
When a per-pull-request limit is configured, a pull request that already has that many pool reviewers on its current head (a review on the head or a live claim) SHALL offer no further job to pool reviewers. An out-of-pool reviewer SHALL still be accepted.

#### Scenario: A third pool reviewer is refused
- **WHEN** The per-pull-request limit is two and two pool reviewers already have a review or a live claim on the current head
- **THEN** A third pool reviewer is not offered the job, while an out-of-pool reviewer is

### Requirement: Default off and explained refusals
Both limits SHALL default to off, keeping today's claim behavior, and every refusal SHALL write one log line naming the limit that applied and SHALL leave the review job in place for the next poll.

#### Scenario: Unset limits change nothing
- **WHEN** Neither limit is configured
- **THEN** Claim behavior and the existing review pipeline tests pass unchanged

#### Scenario: A refused claim is logged and retried
- **WHEN** A claim is refused by a limit
- **THEN** One log line names the limit, and the review job stays queued for the next poll
