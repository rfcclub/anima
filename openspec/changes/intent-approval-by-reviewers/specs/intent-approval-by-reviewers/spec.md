## ADDED Requirements

### Requirement: A reviewer quorum on the current revision approves an intent
The Orca issue workflow SHALL apply the approval label exactly when `INTENT_QUORUM` independent reviewers, none of them the intent's author, have approved the current title+body of the intent. No agent SHALL apply that label.

#### Scenario: Two independent approvals apply the label
- **WHEN** two reviewers on the actor list have each recorded their own approval of the current revision
- **THEN** the workflow applies the approval label within one run and records which revision it was applied for

#### Scenario: One approval is not a quorum
- **WHEN** only one reviewer has approved the current revision
- **THEN** no label is applied

#### Scenario: The author never counts
- **WHEN** the intent's author is on the reviewer roster and has approved its own intent
- **THEN** that approval does not count toward the quorum

#### Scenario: An account outside the actor list approves nothing
- **WHEN** a login that is not on the default-branch actor list records an approval
- **THEN** the approval does not count toward the quorum

#### Scenario: An agent cannot apply the label itself
- **WHEN** an agent calls the GitHub tool to create an issue carrying the approval label
- **THEN** the call is refused and nothing is created

### Requirement: Reviewer decisions are bound to the revision they read
A decision SHALL count only for the exact title+body revision it names, and an edit SHALL invalidate the approval for the new revision.

#### Scenario: A decision on older text never counts
- **WHEN** a reviewer approved a revision that has since been edited
- **THEN** that approval does not count for the current text and no label is applied for it

#### Scenario: An edit after approval withdraws the workflow's label
- **WHEN** the intent text changes after the workflow applied the label
- **THEN** the workflow removes its own label once and records the withdrawal for the new revision

#### Scenario: A leftover label authorises no work
- **WHEN** the approval label is still on an issue whose text changed after the approval
- **THEN** the work lane starts nothing for the new revision

#### Scenario: An edit between enqueue and claim starts nothing
- **WHEN** the work claim runs after the issue title or body changed since the approval was read
- **THEN** no session is spent and the work is blocked with the approval change as the reason

### Requirement: The owner's hand always wins
The owner SHALL be able to apply or remove the approval label by hand, and that choice SHALL be durable for that revision.

#### Scenario: The owner removes a workflow-applied label
- **WHEN** the owner removes the approval label for a revision
- **THEN** a later run does not restore it for that revision

#### Scenario: The owner applies the label by hand
- **WHEN** the owner applies the approval label to an unapproved revision
- **THEN** the workflow never withdraws that label, and the owner's grant admits work for that revision

#### Scenario: A label transition by another account records nothing
- **WHEN** an account other than the repository owner adds or removes the approval label
- **THEN** the workflow records no owner grant or veto

### Requirement: Reviewing is sequential and stops early
The dispatcher SHALL dispatch one reviewer at a time for a revision and SHALL dispatch no further reviewer once that revision is decided.

#### Scenario: One reviewer at a time
- **WHEN** a revision has no decision yet
- **THEN** exactly one reviewer is offered the job, and that same reviewer's job is replayed rather than a second reviewer being dispatched

#### Scenario: A not-ready verdict ends the revision
- **WHEN** the dispatched reviewer records "not ready" for the current revision
- **THEN** no other reviewer is dispatched for that revision and the reason is on the issue

#### Scenario: An edit after not-ready starts over with one reviewer
- **WHEN** the author edits the intent after a "not ready" verdict
- **THEN** exactly one reviewer is dispatched for the new revision

#### Scenario: A quorum ends the revision
- **WHEN** the current revision already carries the quorum
- **THEN** no further reviewer is dispatched

### Requirement: Issue text cannot forge an approval
The workflow SHALL take only the issue number from an event payload, and SHALL read the issue text, its comments and the actor list through the API.

#### Scenario: A crafted issue body forges nothing
- **WHEN** an issue body contains decision markers or mentions an approval
- **THEN** no approval is recorded, because decisions are read from comments attributed to their author by the API

#### Scenario: A lookalike box records nothing
- **WHEN** an account other than the workflow posts a comment containing the approval box marker
- **THEN** it is not treated as the workflow's box and records no decision

#### Scenario: No event field reaches a shell command
- **WHEN** the workflow runs
- **THEN** no event payload field is interpolated into a shell command
