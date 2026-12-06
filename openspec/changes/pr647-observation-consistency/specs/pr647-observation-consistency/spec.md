# Specification

### Requirement: Head observation remains consistent

The reconciler SHALL corroborate a moved pull-request head before advancing and keep an outbox operation pending while a remote head observation is inconsistent with its target.

#### Scenario: Simulated inconsistent reads
- **WHEN** the pull-request endpoint reports a different open head from the recorded head and the branch lookup does not corroborate it
- **THEN** the recorded head remains unchanged and no review is dispatched for the disputed head

#### Scenario: Simulated reads converge
- **WHEN** the pull-request and branch lookups report the same open pull request and head
- **THEN** reconciliation may advance to the corroborated head and dispatch a review once

#### Scenario: Head read changes during dispatch
- **WHEN** the recorded work still targets an outbox operation but a remote read reports another head
- **THEN** the operation remains pending without enqueueing or declaring it superseded

#### Scenario: Local work or pull request actually settles
- **WHEN** the durable work target changes or the pull request closes
- **THEN** obsolete operations may be superseded under the existing state and generation fences
