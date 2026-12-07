# Proposal: intent approval by reviewers

## Why

The approval label `orca:approved` was applied only by the owner's hand, so an intent the reviewers consider ready
waited for a person. The code already expected a workflow to apply it (`src/mesh-jobs/review-message.ts`,
`src/tools/github-app.ts`), but no such workflow existed: `.github/workflows` held only `ci.yml`. Separately, one weak
intent (#779) spent six reviewers, each of which answered "not ready".

## What changes

- **One decision rule, one module** (`src/mesh-jobs/intent-quorum.ts`): `evaluateRevision` decides whether a revision
  carries a quorum, an objection, or is still waiting. Every reader — the review tool, the dispatcher, the label
  reconciliation and the work lane — calls it, so no two readers can disagree about what was approved.
- **Decisions are each reviewer's own record**: a reviewer posts its verdict as its own comment (a marker GitHub
  attributes to that account). The workflow's approval box is display only and is never the evidence, so a comment can
  no longer carry another account's vote.
- **The workflow is the only writer of the label** (`.github/scripts/orca-issue.ts` plus the installable
  `openspec/orca-issue.workflow.yml`): a quorum of `INTENT_QUORUM` independent reviewers on the current revision applies
  the label; an edit after approval withdraws the workflow's own label; the owner's own grant or removal is recorded as
  its own provenance per revision and always wins. The actor list comes from `openspec/actors.yaml` on the default
  branch, so changing who may approve needs a reviewed pull request.
- **Sequential reviewing that stops early** (`buildIntentReviewJob`, `nextIntentReviewer`): a job is keyed by revision
  *and* reviewer and offered to that one reviewer. The first "not ready" ends the revision, and a new revision starts
  again with one reviewer.
- **The label alone authorises nothing** (`workApproved`): the work lane and the dispatcher require evidence bound to
  the exact title+body under work, so a label left over from older text starts no work.
- **Agents cannot apply the label** (`src/tools/github-app.ts`): `issue_create` with the approval label is refused.

## Root cause of the six reviews (#779)

On the base commit the review job was built with `eligible: reviewerMeshIds` — the entire roster — and the idempotency
key was the revision alone. The dispatcher never read the decisions already on the issue, so nothing marked a reviewer
as having answered or a revision as finished. Every reviewer in the roster was eligible for the same job, and each
review that ended without the (then nonexistent) label reported failure, leaving the review claimable again by the next
reviewer. Six reviewers therefore each read the same text and posted the same "not ready".

The fix is structural rather than a retry guard: the dispatcher now reads the issue's recorded decisions and asks
`nextIntentReviewer` which one reviewer, if any, is still owed this revision. The regression tests are
`__tests__/mesh-jobs/pipeline.test.ts` → "one reviewer is dispatched at a time; nobody else until that reviewer
answers" and "the first not-ready verdict ends the revision: no other reviewer is dispatched".

## Impact

Behaviour changes for the intent lane only: dispatch, the review turn's evidence check, label reconciliation and work
admission. No database migration. The workflow file is a template under `openspec/` because `.github/**` is `humanOnly`
in `data/pr-review-policy.json`; installing it is a reviewed owner action.

## Not done here

Nothing in this change is applied to the live repository by this branch: installing the workflow and editing the
actor list take effect only when merged to the default branch.
