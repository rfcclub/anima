# Intent: Pin the host-created commit through publication

## Problem

Host publication creates and records a reviewed commit, then later pushes the staging repository's mutable HEAD. If another writer changes that ref between those steps, the pushed object can differ from the host's commit. The revise guard checks the replacement's parent, but a substituted sibling can have the same parent.

## Desired Outcome

Only the exact commit created by the host is used for that publication. A change to the staging ref before inspection refuses the publish. A ref change after inspection cannot change the object named by the push.

## Scope

- Host-created start-work and revise publication, including their GitHub tool boundary.
- Tests with temporary local Git repositories and a fake GitHub transport.

## Non-Goals

- Changing ordinary model-authored branch pushes or merge/review authority.
- Installing or deploying a service, touching live work stores, or manually rewriting a branch.

## Constraints

- Revise publication retains its recorded-parent inspection and compare-and-swap lease.
- Start-work publication continues to use an ordinary non-force push; its branch may not exist yet.
- No capability or trusted identity is inferred from a mutable staging ref.

## Success Criteria

- SC-1: A substituted staging ref before inspection produces no revise push.
- SC-2: A ref change after inspection cannot redirect the start-work push away from the host-created commit.
- SC-3: Existing valid revise, normal branch and guarded-publish tests retain their behavior; malformed commit pins are refused.

## Risks

The staging directory is host-owned; the reproduction injects a competing writer and does not prove that an ordinary author can write there. Pinning must not turn a start-work push into a force push or change the remote-branch compare-and-swap rule for revises.

## Intent Approval

Status: DRAFT

The owner authorized continuation of the PR work; no separate human gate approval record has been created.
