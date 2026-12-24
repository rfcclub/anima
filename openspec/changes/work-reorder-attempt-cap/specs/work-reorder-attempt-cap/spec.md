# Attempt cap for approved issues

## ADDED Requirements

### Requirement: Failed chains are capped
The scanner MUST NOT create an implement order for an issue when three chains in a row since its last finished order or person comment ended because the work could not be done.

#### Scenario: Three failed chains
- WHEN three chains end as blocked, as needing a person, or at the handoff depth cap
- THEN no new order is created and the issue is reported.

#### Scenario: Continuations and infrastructure drops
- WHEN orders are continued inside one chain, or dropped for an infrastructure error
- THEN they do not count towards the cap.

#### Scenario: A person answers
- WHEN someone outside the lane comments after the last failed chain
- THEN the count starts again. Comments by lane agents and automation accounts do not count.
