# Merge standard

Applies to every repository and every agent (authors, reviewers, the one who merges). Set by the owner on 2026-12-08 after review rounds kept reopening a pull request for edge cases. Findings are made once; a pull request is judged on whether it works, not on whether it is perfect.

## Evidence

- One observation is not yet proof. Two or more independent observations of the same result are enough to state a finding. Do not ask for N more runs. Two observations are sufficient, not mandatory: a deterministic failing check or conclusive source evidence on the exact head can justify a finding on its own.
- Always say what was measured and what was inferred. Never claim a result that has no output behind it.

## The three questions

1. **Normal operation.** When the feature is used the normal way (default configuration, no injected fault), does it work? If it works and only edge cases fail, it may merge.
2. **Likelihood of breaking.** Is there a high chance it breaks something that works today or breaks in ordinary use? If yes, it must not merge.
3. **Main versus secondary flows.** If the main flows pass and only one or two secondary flows fail, it may merge.

## Severity

Score a finding on two axes.

- **Reach (R).** R1: ordinary use, no injected fault, including concurrency the product is designed to handle (for example parallel runs of a main flow). R2: needs an environment fault (I/O error, read-only directory, process killed mid-run) or concurrency the product is not expected to handle. R3: needs someone to misuse it on purpose. A deterministic failure under ordinary concurrency is R1 even when the test controls the timing.
- **Impact (I).** I1: a wrong pass or ship, data loss, or an exposed secret. I2: a wrong block or hold (it fails closed), or poor diagnostics. I3: cosmetic.

Decision:

| Finding | Decision |
| --- | --- |
| I1 at R1; a regression of something that worked on the base branch; red CI; an exposed secret at any reach | **Blocks merge** (severe) |
| I1 at R2 or R3 | Merge, file a bug labelled `next` |
| I2 or I3 at any reach | Merge, file a bug in the backlog |
| Main flows pass, one or two secondary flows fail | Merge, file a bug per failing flow |

Precedence: the explicit blockers in the first row (regression, red CI, exposed secret) override the reach defaults and the disagreement rule below. A security or gate-integrity rule that another document makes non-negotiable (for example a SEAL block) still applies; this standard does not override it.

## Process

- Review at most two rounds per pull request. After round two only a severe finding can block. The cap ends general review rounds; it does not end verification that a blocker fix works, nor the approval and green CI that the merge rules require on the actual head being merged.
- Every finding is labelled SEVERE or NON-SEVERE, with a reproduction. Two reviewers disagreeing: it is severe only when the reproduction runs without an injected fault.
- Do not repeat a finding already filed or documented as a limit.
- Non-severe findings do not block. The merger files one bug per finding (English, with the reproduction) when merging.
- Never turn a failed gate into a pass to finish faster; fix it or file it as a severe finding.

## Review threads (owner, 2026-12-09; every author, agent and worker)

- Before a push, resolve every review comment locally: fix it in the files, or decide it is not a defect and keep the reason. Do not push with an open comment you have not answered.
- After the push, reply on every review thread on the pull request with what changed (the commit) or why nothing did, then resolve the thread. Never resolve a thread without a reply.
- A thread that is already resolved still gets a reply, and is resolved again if it was reopened.
- The reply is English, states the evidence (commit, test, measured output), and does not quote private chat.

## Posting review comments on GitHub (owner, 2026-12-20)

Every finding that should block a merge must reach GitHub as a review, not as a plain comment:

- Submit it through the GitHub review tool (`anima_github action=review` in ANIMA; the equivalent review API or tool elsewhere) with review event `REQUEST_CHANGES`.
- Put each blocking finding in an inline comment on the changed line (`comments=[{path, line, body}]` in the review tool) so it becomes a review thread. Put context that does not require a change in the review body only.
- Use `APPROVE` when there is no blocking finding. Use `COMMENT` only for an incomplete review, and never to carry a `REQUEST_CHANGES` verdict.
- Do not post findings only as a pull-request or issue comment, a chat message, or a review body sent with event `COMMENT`: GitHub counts only the review decision and review threads, so those are not enforced by auto-merge or the required-conversation-resolution rule.
- After posting, verify the review shows the expected state (`CHANGES_REQUESTED` or an unresolved thread), not a plain `COMMENTED` review.

## Merging

Merge when the head is approved by someone other than the author, CI is green, and no severe finding is open. The owner may override in either direction; an explicit owner order beats this document.
