# Implementation Plan: reviewer-humanizer

## Tasks

### Task 1: Add the reviewer writing standard

**Files:**
- Modify: `src/mesh-jobs/review-message.ts`
- Test: `__tests__/mesh-jobs/review-message.test.ts`

- [ ] Add failing tests for the writing-standard block in both prompt builders, the required wording, the size cap and unchanged contract strings; run them before implementation and retain the expected failures.
- [ ] Add the exported `REVIEWER_WRITING_STANDARD` constant with the source, version and licence comment, and interpolate it once in `buildReviewMessage` and once in `buildIntentReviewMessage`.
- [ ] Run the focused review-message tests and the related mesh-jobs tests.

## Verification

- [ ] Run typecheck and an appropriate build.
- [ ] Run Orca verify, gate-plan and gate-code when the local CLI and approval state allow; report each result as returned.
- [ ] Run the public-content guard before publishing.
- [ ] Confirm author, revise and pull-order prompts are unchanged.
