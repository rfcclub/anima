# Design: cap review load per reviewer and reviewers per pull request

The reviewer choice already happens in one place: `chooseReviewers` in `src/work/review-assignees.ts`, fed by the reconciler (`chooseReviewers` in `src/work/reconciler.ts`). The caps are one more input to that pure function, so a refusal is decided before Mesh is asked and the job's eligible list never names a capped reviewer.

## Counting sources (no new GitHub call per claim)
- **Per reviewer:** the reconciler walks `store.listWorks()` once per slide and keeps the open pull requests (plus live claims read from the `rereview_jobs` rows it already escalates) each pool reviewer holds. A work whose pull request is accepted/closed/merged is not counted.
- **Per pull request:** for the head being offered, the reviews already read for the standing-change-request check (`github.reviews`) name pool reviewers on this head, and the live claims of the job rows for the same head name the rest.
- Out-of-pool reviewers (external reviewers and reviewers on other hosts) are matched by GitHub login against `externalReviewers` and are skipped by both counts.

## Configuration
`work.reviewerLoadCap` and `work.reviewersPerPullRequestCap` (integers >= 1, optional) in the mesh jobs config; absent means off. `work.externalReviewers` already exists.

## Refusal
A capped reviewer is recorded with level 3 and a reason naming the cap ("limit: 2 open reviews held" / "limit: 2 pool reviewers on this head"). One log line per refusal is written by the reconciler. If the cap leaves nobody eligible the existing "no reviewer is free" path keeps the outbox entry pending, so the job is retried, never dropped.

## Testing
Unit tests in `__tests__/work/review-assignees.test.ts` for the pure choice (caps on/off, out-of-pool unaffected, reason text), and reconciler tests for the counting and the log line.

## Limitations
The per-reviewer count is the service's own view of the store and Mesh, not GitHub's: a review posted outside the service is not counted. Limits are deployment configuration, not policy owned by this repository.
