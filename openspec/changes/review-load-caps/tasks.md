# Plan: cap review load per reviewer and reviewers per pull request

- [ ] RED: unit tests in `__tests__/work/review-assignees.test.ts` for `chooseReviewers` with a per-reviewer cap (a reviewer holding the cap is level 3 with a reason naming it), a per-pull-request cap (a third pool reviewer is refused while an out-of-pool reviewer is still picked), and both caps unset (existing selections unchanged).
- [ ] RED: reconciler test that a reviewer holding two open reviews is not offered a third job and gets the refusal log line, and is offered again once one pull request closes.
- [ ] Parse `work.reviewerLoadCap` and `work.reviewersPerPullRequestCap` in `src/mesh-jobs/config.ts` (optional integers >= 1, unknown/malformed rejected), carry them through `MeshJobsWorkConfig` into `ReconcilerConfig`.
- [ ] Count open reviews per pool reviewer from `store.listWorks()` + live claims of `rereview_jobs` rows in `src/work/reconciler.ts`, and pool reviewers on the offered head from the reviews already read plus live claims; skip out-of-pool logins.
- [ ] Extend `ChooseReviewersInput` and `chooseReviewers` with the caps and the counts, refusing capped reviewers at level 3 with a reason naming the limit.
- [ ] Write one log line per refusal in the reconciler; keep the outbox entry pending when nobody is eligible.
- [ ] GREEN: focused tests (`bun test __tests__/work/review-assignees.test.ts __tests__/work/runtime.test.ts`), then `bun run typecheck`.
- [ ] Publish-guard with `--since origin/master` (the known email failure in `scripts/publish-guard.test.ts:65` is pre-existing on master).

## Acceptance criteria mapping
- SC-1: the reconciler test with the limit set to two and a closed pull request.
- SC-2: the unit test with two pool reviewers on one head and an out-of-pool reviewer.
- SC-3: the existing tests run unchanged with both caps unset.
- SC-4: the refusal log line asserted in the reconciler test.
