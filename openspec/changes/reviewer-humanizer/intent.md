# Intent: reviewer-humanizer

## Raw Request

The owner, 2026-12-01: when the ANIMA agents review, they must use the humanizer skill; if the skill is not
known, look it up.

## Problem

Review text that the colony posts to GitHub (pull request reviews and intent-review comments) can read like
generic assistant prose: contrast framings ("not just X, it is Y"), one-line closers, staged openers, forced
triads, inflated praise, filler. Reviewers read it as noise and it hides the findings. The reviewer prompts in
`src/mesh-jobs/review-message.ts` (`buildReviewMessage`, `buildIntentReviewMessage`) do not mention any writing
standard; nothing in the repository refers to the humanizer skill.

The humanizer skill is the open-source `blader/humanizer` (MIT licence; v3.1.0 checked locally). It rewrites
AI-sounding prose into the writer's own voice without changing what it says and without inventing anything. Its
`SKILL.md` is about 31 KB, too large to attach to every review turn.

## Desired Outcome

Give every reviewer turn a short, fixed writing standard distilled from the humanizer skill, and keep the
existing review contract untouched.

- Add a compact block to both reviewer prompts: write plainly for one reader; keep each sentence only if it adds
  a fact; avoid the strongest tells (not-X-but-Y contrasts, one-line closers, staged openers, sayings that sound
  deep, arguing with no one, forced triads, inflated praise, sales language, filler); say what is wrong and where,
  nothing more.
- The block is data in one place (one constant), so the wording can change without touching the prompts' logic.
- Record the source, version and licence of the skill next to that constant.
- Hard limits that already exist stay and take priority over style: English only, first line is the verdict,
  `Reviewer: <agent>` marker, at most 150 words, exact quoted diff lines unchanged, at most 3 findings, no
  guessing where the diff cannot show something.
- Style rules never change a verdict and never remove a finding.

## Non-goals

- Revise or author prompts, issue and pull request descriptions written by workers (separate decision).
- Rewriting or editing reviews that were already posted.
- Detecting AI text automatically, or rejecting a review because of its style; the owner asked for the standard,
  not a gate.
- Installing the full skill for the agents or fetching it at runtime.

## Constraints

- The existing review contract (English, verdict first, agent marker, word limit, quoted diff lines, one tool
  call) is unchanged and outranks style.
- The block is a short fixed text, with the source, version and licence of the skill recorded beside it.
- Everything written to GitHub is English. Tests come first, per the project workflow.

## Success Criteria

- Both prompt builders output text that contains the writing-standard block exactly once.
- The existing prompt contract strings (English only, verdict first line, `Reviewer:` marker, 150-word limit,
  quote-the-diff rule, exactly one tool call) are still present and unchanged.
- The block stays under a small fixed size (to be set in the spec) so a review turn's token cost does not grow
  noticeably.
- A test fails if the block is removed from either builder.
- No GitHub text is posted by this change; no colony details in the block.

## Open questions for the spec (not decided here)

- Whether the revise and worker prompts should get the same block (the owner said "review").
- Exact size cap and whether the block lives in `review-message.ts` or a shared prompt-parts module.
