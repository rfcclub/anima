# Merge standard

Applies to every repository and every agent (authors, reviewers, the one who merges). Set by the owner on 2026-12-08 after review rounds kept reopening a pull request for edge cases. Findings are made once; a pull request is judged on whether it works, not on whether it is perfect.

## Evidence

- One observation is not yet proof. Two or more independent observations of the same result are enough to state a finding. Do not ask for N more runs.
- Always say what was measured and what was inferred. Never claim a result that has no output behind it.

## The three questions

1. **Normal operation.** When the feature is used the normal way (default configuration, no injected fault), does it work? If it works and only edge cases fail, it may merge.
2. **Likelihood of breaking.** Is there a high chance it breaks something that works today or breaks in ordinary use? If yes, it must not merge.
3. **Main versus secondary flows.** If the main flows pass and only one or two secondary flows fail, it may merge.

## Severity

Score a finding on two axes.

- **Reach (R).** R1: ordinary use, no injected fault. R2: needs concurrency or an environment fault (I/O error, read-only directory, process killed mid-run). R3: needs someone to misuse it on purpose.
- **Impact (I).** I1: a wrong pass or ship, data loss, or an exposed secret. I2: a wrong block or hold (it fails closed), or poor diagnostics. I3: cosmetic.

Decision:

| Finding | Decision |
| --- | --- |
| I1 at R1; a regression of something that worked on the base branch; red CI; an exposed secret at any reach | **Blocks merge** (severe) |
| I1 at R2 or R3 | Merge, file a bug labelled `next` |
| I2 or I3 at any reach | Merge, file a bug in the backlog |
| Main flows pass, one or two secondary flows fail | Merge, file a bug per failing flow |

A security or gate-integrity rule that another document makes non-negotiable (for example a SEAL block) still applies; this standard does not override it.

## Process

- Review at most two rounds per pull request. After round two only a severe finding can block.
- Every finding is labelled SEVERE or NON-SEVERE, with a reproduction. Two reviewers disagreeing: it is severe only when the reproduction runs without an injected fault.
- Do not repeat a finding already filed or documented as a limit.
- Non-severe findings do not block. The merger files one bug per finding (English, with the reproduction) when merging.
- Never turn a failed gate into a pass to finish faster; fix it or file it as a severe finding.

## Merging

Merge when the head is approved by someone other than the author, CI is green, and no severe finding is open. The owner may override in either direction; an explicit owner order beats this document.
