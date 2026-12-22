# Plan: intent approval by reviewers

- [x] Add the shared decision module `src/mesh-jobs/intent-quorum.ts` and its failing tests in
      `__tests__/mesh-jobs/intent-quorum.test.ts`: a quorum on the current revision, the author never counting, an
      out-of-roster login approving nothing, and a decision bound to the revision it names.
- [x] Record each reviewer's decision as its own comment (`approve_intent`, `issue_comment verdict="not-ready"`), in
      `src/tools/github-app.ts`, with failing tests in `__tests__/tools/github-app.test.ts`.
- [x] Refuse an agent's attempt to apply the approval label (`issue_create` with `orca:approved`) with a failing test.
- [x] Build the Orca issue workflow (`.github/scripts/orca-issue.ts`) and its installable template
      (`openspec/orca-issue.workflow.yml`), driven by failing tests in `__tests__/runtime/orca-issue-workflow.test.ts`:
      quorum applies the label, an edit withdraws the workflow's own label, the owner's hand wins, and no event field
      reaches a shell command.
- [x] Add the default-branch actor list (`openspec/actors.yaml`), read only from `reviewers:`.
- [x] Make reviewing sequential and early-stopping: one job per revision and reviewer, the first "not ready" ends the
      revision, in `src/mesh-jobs/pipeline.ts` with failing tests in `__tests__/mesh-jobs/pipeline.test.ts`.
- [x] Require the label to name the revision under work (`workApproved`), in the dispatcher
      (`src/mesh-jobs/pipeline.ts`) and the work claim (`src/work/consumer.ts`), with failing tests in
      `__tests__/work/intent-approval-claim.test.ts`.
- [x] Check the review turn's evidence against the reviewer's own decision for the revision it read
      (`src/mesh-jobs/consumer.ts`).
- [x] Share one canonical eligible roster between the dispatcher and the workflow: `eligibleRoster`, `joinRosters`,
      `labelAction` honouring an objection, and `nextIntentReviewer` taking the joined roster as the decision's roster
      (`src/mesh-jobs/intent-quorum.ts`, `src/mesh-jobs/pipeline.ts`), with failing tests in
      `__tests__/mesh-jobs/intent-quorum.test.ts`, `__tests__/mesh-jobs/pipeline.test.ts` and
      `__tests__/runtime/orca-issue-workflow.test.ts`.
- [x] Reproduce the six-review cause and keep it from returning: the base built one job offered to the whole roster,
      keyed by revision alone, and the dispatcher read no existing decisions.
- [x] Run the focused suites, the wider Mesh/work/tools suites and the review-loop eligibility suite; record results.
- [ ] Install `openspec/orca-issue.workflow.yml` as `.github/workflows/orca-issue.yml` and confirm the actor list. That
      path is `humanOnly` in `data/pr-review-policy.json`, so this is an owner action through a reviewed pull request,
      taken after this change is merged; this branch does not install it.

## Checks run

- `bun test __tests__/mesh-jobs/intent-quorum.test.ts __tests__/runtime/orca-issue-workflow.test.ts
  __tests__/tools/github-app.test.ts __tests__/tools/github-mcp.test.ts __tests__/work/intent-approval-claim.test.ts
  __tests__/mesh-jobs/consumer.test.ts __tests__/mesh-jobs/pipeline.test.ts __tests__/mesh-jobs/lane-label.test.ts
  __tests__/mesh-jobs/limit-continuation.test.ts __tests__/work/open-pr-rearm.test.ts
  __tests__/tools/review-budget-process.test.ts` — 486 pass, 0 fail.
- `bun test __tests__/work/pinned-job-eligibility.test.ts` — 16 pass; the two heartbeat/socket cases that bind a local
  port fail identically on the unmodified base in this sandbox.
- `bun test __tests__/review-loop/eligibility.test.ts` — passes; the review-path policy is unchanged.
- `bun run typecheck` cannot run in this sandbox: `TS2688: Cannot find type definition file for 'bun-types'` because
  `node_modules` is absent. This predates the branch. The changed files were read by hand instead.
- `__tests__/mesh-jobs/headless-review.test.ts` and `client.test.ts` fail with `EADDRINUSE` in this sandbox; they fail
  identically on the unmodified base and are unrelated.

## Not verified here

- The workflow has never run in GitHub Actions: this sandbox has no network, no token and no runner. Its behaviour is
  covered by `runOrcaIssue` over an in-memory port, and the YAML is checked structurally (event list, permissions,
  pinned action SHAs, no `github.event` in `run:`), not by an actual run.
- No live issue was reviewed or labelled by this branch.
