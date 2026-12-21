## Design

### One decision rule, one module

`src/mesh-jobs/intent-quorum.ts` is the only place that decides what a revision carries. `evaluateRevision({comments,
revision, authorLogin, reviewers})` returns `approved` (a quorum of independent approvals), `not-ready` (a reviewer's
objection) or `waiting`, plus which logins approved and who objected. The author and any login outside the roster are
excluded there, once, so the review tool, the dispatcher, the label reconciliation and the work lane cannot disagree.

`eligibleRoster` is that one roster: the given logins de-duplicated by case, with the intent's author removed, and both
`evaluateRevision` and `nextIntentReviewer` read it, so "who may approve" and "who is spent next" cannot diverge.

### Two rosters, one eligible set

The lane's configured reviewers (`work.reviewers`) and the default-branch actor list (`openspec/actors.yaml`, which the
workflow counts) are read in different places. Counting only one side let a login approve on the workflow's side and be
invisible to the dispatcher, so a revision with its quorum never started. The dispatcher therefore reads the actor list
too, and `joinRosters` unions the two minus the author (`eligibleRosterFor` in `src/mesh-jobs/pipeline.ts`). Only a lane
reviewer can be sent a review job, so `nextIntentReviewer` takes the joined roster as the decision's `roster` but picks
the next slot among the configured `reviewers`. A difference between the two lists is logged with `configuredOnly` /
`branchOnly`: a mismatch is visible, never a silent stall with nobody eligible.

### Decisions are each reviewer's own record

A verdict is a comment GitHub attributes to the reviewer's own account, carrying a hidden marker naming the revision
(`<!-- anima-approval:<rev> -->` or `<!-- anima-objection:<rev> -->`). The comment's author and the marker must agree,
so no account can vote on another's behalf and no later writer can drop a vote by editing a comment it does not own.
The workflow's approval box is display only; a lookalike box posted by any other account records nothing. Legacy
`by:` markers keep counting only when the named login is that comment's author, so decisions recorded before this
change are not silently lost.

A reviewer's latest word wins: an objection later replaced by an approval no longer ends the revision, and an approval
later withdrawn no longer counts. GitHub keeps an edited comment at its original list position, so ordering uses the
comment's edit time when present and falls back to list position otherwise.

An ordinary comment (a question, a clarification) is not a verdict. The tool writes `<!-- anima-review-note:<rev> -->`
on such comments during a review turn, and a comment that names a revision without that note is still read as "not
ready" — that is the shape every verdict had before the note marker, so a rejection already on an issue ends its
revision instead of spending a second reviewer.

### The workflow is the only writer of the label

`openspec/orca-issue.workflow.yml` runs `.github/scripts/orca-issue.ts` on `issues` and `issue_comment` events from the
default branch. It takes only the issue number from the payload; the issue text, the comments and the actor list
(`openspec/actors.yaml`) are read through the API. No payload field is interpolated into a shell command or a label
write, so a crafted issue body can neither trigger nor forge an approval.

`labelAction` decides the label from the same `evaluateRevision`: a quorum applies it, an edit after approval withdraws
the workflow's own, and the owner's own hand is untouched. Provenance is durable and per revision: the workflow writes
the marker comment *before* the label (an interrupted run then leaves provenance with no label, which the next run
applies, rather than a label with no transition, which would read as the owner's own and never be withdrawn), and it
records the owner's grant and veto as their own markers so a replay never restores a removed label or withdraws a
granted one. Only the repository owner's authenticated label transition is an owner action; anyone else with labeling
access can touch any label, and that must not become a durable owner decision.

The workflow file is a template under `openspec/` because `.github/**` is `humanOnly` in `data/pr-review-policy.json`:
it is installed by copying it to `.github/workflows/orca-issue.yml` through a reviewed owner pull request. Nothing is
installed by this branch.

### The label alone authorises nothing

`workApproved` requires the label *and* evidence bound to the exact title+body under work: a quorum on that text, the
workflow's grant for it, or the owner's revision-scoped grant. The dispatcher reads the issue comments and refuses an
issue whose label does not cover the revision it just read; the work claim re-checks the same revision, so an edit
between enqueue and claim spends no session. The revision hash is `intentRevision` — the same one the review tool
writes into every marker — so decisions that already exist stay readable.

### Sequential reviewing that stops early

A review job is keyed by revision *and* reviewer and offered to that one reviewer, so the next reviewer is a new job
while a replay of a reviewer that has not answered is the same job. `nextIntentReviewer` returns the first eligible
roster entry that has not answered for this revision and is not the author, or null when the revision is decided
(quorum or objection). The dispatcher asks it before enqueuing, which is what stops a second reviewer from ever being
spent on a revision that already has a "not ready".

One rule, both paths: `labelAction` and `workApproved` take the same `evaluateRevision` decision, so a "not ready"
standing on the current text stops the label being applied and stops work starting exactly as it stops another
reviewer from being spent. The owner's own grant and veto are read first in both and still win.

### The six reviews on #779

On the base commit the job carried `eligible: reviewerMeshIds` (the whole roster) and an idempotency key of the
revision alone, and the dispatcher read no decisions. Every reviewer was eligible for the same job; each review that
did not end with the (then nonexistent) label reported failure, so the job stayed claimable and the next reviewer took
it. The fix removes the class rather than adding a retry guard: eligibility is derived from the one reviewer the job is
for, and the dispatcher refuses to dispatch a decided revision. Tests: "one reviewer is dispatched at a time; nobody
else until that reviewer answers" and "the first not-ready verdict ends the revision: no other reviewer is dispatched".

## Tests and limitations

Focused suites: `__tests__/mesh-jobs/intent-quorum.test.ts`, `__tests__/runtime/orca-issue-workflow.test.ts`,
`__tests__/mesh-jobs/pipeline.test.ts`, `__tests__/tools/github-app.test.ts`,
`__tests__/work/intent-approval-claim.test.ts`, `__tests__/mesh-jobs/consumer.test.ts`.

The workflow tests drive `runOrcaIssue` against an in-memory issue port, so they prove the handler's decisions and
writes but not GitHub's own event delivery or label permissions. `bun run typecheck` cannot run in this environment
(`TS2688: Cannot find type definition file for 'bun-types'`, missing `node_modules`) and the sandbox-only mesh suites
(`headless-review.test.ts`, `client.test.ts`) fail on port binding; both are pre-existing and unrelated. `__tests__/
work/consumer.test.ts` needs a workspace build (`@anima/continuity-core`) and is pre-existing.

The label is only as trustworthy as the GitHub App's account: a reviewer that could post as another login would defeat
attribution. That is the existing four-eyes boundary, not a new one.
