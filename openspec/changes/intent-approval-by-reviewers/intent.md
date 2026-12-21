# Intent: intent approval by reviewers

## Raw Request

The owner, 2026-12-06: when the independent reviewers approve an intent, a workflow action should apply the approval
label, so the owner is no longer the only account that can approve. And when an intent is not ready, only a few
reviewers should be spent on it: today six reviewers were dispatched on one weak intent and all six said "not ready".

## Problem

- The approval label is applied only by the owner's account. An intent the reviewers consider ready waits for a person.
- The code already expects a different path ("the workflow then applies the approval label"), but this repository had
  no such workflow: `.github/workflows` held only `ci.yml`, so there was no approval box and no label automation.
- One generated incident issue (#779) received six separate "not ready" comments from six reviewers within about ten
  minutes, all giving the same reason.

## Desired Outcome

- A repository-hosted workflow applies the approval label when the review rule is met, and nothing else applies it
  except the owner.
- The review rule is a quorum of independent reviewers on the current revision of the intent. Default: two approvals,
  none of them from the intent's author.
- Reviewing is sequential and stops early: the first reviewer decides; if it says "not ready", no further reviewer is
  dispatched for that revision. A new revision (edited title or body) starts again with one reviewer.
- Editing an approved intent invalidates the approval for the new revision.
- The owner can still apply or remove the label by hand, and that always wins.

## Non-goals

- Approval of pull requests and merging.
- Removing the owner's ability to approve.
- Changing what a reviewer looks for when it judges readiness.

## Constraints

- An agent never applies the approval label itself; only the workflow does, from recorded reviewer decisions.
- Reviewer decisions are bound to the intent revision they read. A decision on an older revision never counts.
- The author of an intent never counts toward its quorum.
- The workflow reads its actor list from the default branch, so changing who may approve needs a reviewed pull request.
- Issue text is untrusted input to the reviewers; it must not be able to trigger or forge an approval.

## Success Criteria

- WHEN two independent reviewers approve the current revision THEN the workflow applies the label within one poll and
  the work lane starts the work.
- WHEN the first reviewer says "not ready" THEN no other reviewer is dispatched for that revision, and the reason is
  on the issue.
- WHEN the author edits the intent after a "not ready" THEN exactly one reviewer is dispatched for the new revision.
- WHEN an intent is edited after approval THEN the label no longer authorises work for the new revision.
- WHEN an agent tries to apply the label directly THEN it is refused.

## Decisions taken as defaults

- The quorum is two approving reviewers; the first "not ready" ends review of that revision.
- Reviewers are the existing reviewer roster; the repository owner stays an approver.
