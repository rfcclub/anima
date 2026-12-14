# Intent: Correct revise checkpoint routing

## Problem

A dirty revise session ending at its deadline or iteration limit can be refused by the start-work checkpoint continuation predicate before its host publish is attempted. The recorded reason can incorrectly claim that the work has exhausted its sessions.

## Desired Outcome

A proven, fenced revise session with a pull request reaches its existing host publish path, while the start-work checkpoint continuation keeps its existing behavior.

## Scope

- Distinguish start-work limit checkpoints from revise publishing.
- Cover both deadline and iteration-limit revise stops.

## Non-Goals

- Changing publication guards, retry limits, lease fencing, or the work store schema.
- Running sessions, modifying work databases, or deploying the change.

## Success Criteria

- A dirty revise deadline with checkpointing configured reaches host publish without requesting a start-work checkpoint.
- A dirty revise iteration stop with checkpointing configured reaches host publish without requesting a start-work checkpoint.
- A dirty eligible start-work limit stop still checkpoints and continues.

## Intent Approval

Status: DRAFT

Approved by:
Date:
