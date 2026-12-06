## ADDED Requirements

### Requirement: Budget belongs to an agent, not to a work
The work lane SHALL grant execution budget to an agent and SHALL NOT carry a
session-count or total-time allowance on a work record.

#### Scenario: SC-1 A work past today's per-work limits keeps running on agent budget
- **WHEN** a work has used more sessions or more execution time than the current per-work limits allowed, and its author still has budget
- **THEN** the next session is reserved and the work is not moved to `blocked`

#### Scenario: SC-2 Spending budget never blocks a work
- **WHEN** a session is charged against an agent's budget
- **THEN** the work's state does not become `blocked` because of that charge alone

### Requirement: An agent requests budget with evidence
The lane SHALL record a budget request carrying what was done, what is left and
how much more is asked for, and SHALL keep the requesting agent's works in a
non-terminal state while the request is open.

#### Scenario: SC-3 A spent budget files one request and leaves the work waiting
- **WHEN** an agent's budget is spent and one of its works is unfinished
- **THEN** exactly one budget request with its evidence is recorded, that work stays non-terminal, and another agent that has budget keeps running

#### Scenario: SC-4 A refused or unanswered request is not terminal
- **WHEN** a budget request is refused, or the deadline passes with no answer
- **THEN** the works stay waiting and are listed with the request as the reason; no work is moved to `blocked` by the refusal

### Requirement: A grant continues the work without an operator command
The lane SHALL grant budget automatically when the request shows progress since
the previous grant and stays within the ceiling, and SHALL record who granted
what.

#### Scenario: SC-5 Progress within the ceiling is granted automatically
- **WHEN** a request shows progress since the previous grant and asks no more than the ceiling
- **THEN** the grant is recorded and the work continues from its last handoff with no operator command

#### Scenario: SC-6 No progress or above the ceiling waits for a person
- **WHEN** a request shows no progress since the previous grant, or asks above the ceiling
- **THEN** no session is reserved for that agent until a person grants it, and that person is notified once

#### Scenario: SC-7 An agent never grants its own budget
- **WHEN** a grant is recorded
- **THEN** the granting identity is not the agent that made the request, and a grant attempted by the requesting agent is refused

### Requirement: One session stays bounded
The lane SHALL bound each session in time and iterations, keep the agent's
progress at that bound, and continue from it in a later session.

#### Scenario: SC-8 A session bound keeps work that passes the publish checks
- **WHEN** a session reaches its time bound with uncommitted changes that pass the publish checks
- **THEN** those changes are committed with a handoff note and the next session starts from that commit

#### Scenario: SC-9 An untrusted stop does not re-arm anything
- **WHEN** a session ends without trustworthy evidence that it stopped at a bound
- **THEN** no work is re-armed and no budget is granted on that stop

### Requirement: Allowance blocks made under the old rule re-arm once
The lane SHALL treat works blocked only because a per-work allowance ran out as
eligible again, behind the existing recovery tree checks.

#### Scenario: SC-10 An allowance-blocked work becomes eligible after the tree checks
- **WHEN** a work was blocked only for sessions or total time and its tree passes the recovery checks
- **THEN** it is eligible again with or without a pull request, without an operator command

#### Scenario: SC-11 A work that fails the tree checks is listed, not forced
- **WHEN** a work blocked for an allowance fails the recovery tree checks
- **THEN** it is listed with the failing check and is not made eligible

### Requirement: Existing records and reporting stay usable
The lane SHALL keep existing work records readable across the change and SHALL
expose each agent's remaining budget, open requests and waiting works.

#### Scenario: SC-12 Existing records stay readable
- **WHEN** a work record written before this change is read
- **THEN** it is read without error and its caps are interpreted under the new rule

#### Scenario: SC-13 Budget state is visible
- **WHEN** an agent's remaining budget, open requests or waiting works are queried
- **THEN** each is reported for that agent

#### Scenario: SC-14 An estimate is never a limit
- **WHEN** an issue or a work carries an effort estimate
- **THEN** the estimate is shown to the person deciding a budget request and is not used as a cap, a block reason, or a ground for refusing a session
