## Why

Reviewer turns post GitHub reviews and intent-review comments in generic assistant prose. The existing reviewer prompts contain no writing standard and do not use the humanizer skill.

## What Changes

- Add one compact, single-sourced writing standard distilled from `blader/humanizer` v3.1.0 (MIT).
- Render it once in both `buildReviewMessage` and `buildIntentReviewMessage`.
- Keep the existing review contract and author/revise prompts unchanged.

## Impact

Only `src/mesh-jobs/review-message.ts` and its unit tests change. No runtime configuration, dependencies, schema or GitHub text is modified by the change itself.
