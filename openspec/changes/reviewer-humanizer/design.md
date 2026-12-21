## Architecture

Add one exported string constant in `src/mesh-jobs/review-message.ts` containing the compact writing standard distilled from `blader/humanizer` v3.1.0 (MIT). Both prompt builders interpolate that constant as their own paragraph: `buildReviewMessage` places it after the severity and round rules and before the tool instruction; `buildIntentReviewMessage` places it after the security paragraph and before the action instructions.

The block stays small so every reviewer turn carries little extra input. The full humanizer `SKILL.md` is about 31 KB and is not attached to prompts or installed by this change. The constant's comment records the skill source, version and licence.

Existing prompt rules stay byte-for-byte where they already are. The writing standard explicitly says style never changes the verdict or removes a finding, and no prompt logic branches on style.

## Test Strategy

Extend `__tests__/mesh-jobs/review-message.test.ts` with tests that:
- assert both builders output the same non-empty standard exactly once;
- assert the standard covers the required plain-writing and anti-tell wording;
- assert its length stays under 600 characters;
- assert the existing review and intent-review contract strings remain present;
- assert the constant is exported from `review-message.ts`.

These are unit tests over prompt text. No network, model call or GitHub write is part of verification.

## Data and Dependencies

No schema, dependency, configuration or deployment changes. The skill checkout remains outside the repository and outside this change.
