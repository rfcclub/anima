# Evidence-backed self-model evolution (spike, #938)

Prototype only. No production identity migration, no authority expansion.
Code: `src/substrate/evidence-evolution.ts`. Experiment:
`src/experiments/self-model/experiment.ts`. Tests:
`__tests__/substrate/evidence-evolution.test.ts`.

## Design

An append-only log, `_claims/evolution.jsonl`, sits beside the attributed-claims
log (#619, #816) and reuses its vocabulary (author, subject, evidence,
supersedes, commitment). Nothing is edited. A status is derived by replay:

| Status | Meaning |
|--------|---------|
| `commitment` | Owner-authored. Only the same owner can supersede or revert it. |
| `verified` | At least 2 independent external origins, more than the contradicting ones. |
| `observation` / `hypothesis` | Below the bar. Always tagged `[unverified:...]` in the projection. |
| `refuted` / `superseded` / `contested` | Kept in history, hidden from the facts. |

- Self-reports never count as evidence. Repetition and stated confidence never promote.
- Evidence sharing an `origin` is correlated and counts once.
- A correction supersedes only if the correction is itself verified.
- A rewrite of an owner commitment by another author is kept as an
  attributable `owner-protected` conflict; the commitment stays current.
- Rollback: replay a prefix (`upTo`) or append a `revert` event (same author only).
- Replay sorts events by content id, so the projection does not depend on the
  order concurrent writers appended in. Each event is one `O_APPEND` write.

## Experiment

30 synthetic scenarios, 5 per category: true learning, misleading self-report,
repeated false claim, contradictory observation, cross-harness conflict,
correction (3 plain, 2 owner-protected). Expected outcomes are fields of each
scenario. Baseline = last writer wins, stated confidence trusted, evidence ignored.

| Metric | Baseline | Evidence-gated |
|--------|----------|----------------|
| False promotion rate | 0.83 | 0.00 |
| Owner commitments overwritten | 2 | 0 |
| Correction recall (3 plain) | 0.00 | 1.00 |
| Brier score (lower is better) | 0.540 | 0.175 |
| Projection fidelity | 0.37 | 1.00 |
| History retention | 0.67 | 1.00 |
| Events read | 77 | 77 |
| Projection size (chars) | 580 | 3891 |

Reproduce: `bun test __tests__/substrate/evidence-evolution.test.ts`.

## Limitations

- Synthetic, hand-written scenarios; the prototype was built knowing them.
  A perfect score shows the rules are coherent, not that they generalize.
- No model is called, so "same model and budget" holds trivially. Cost is a
  proxy (events read, projection size), not tokens or money.
- The baseline is a strawman: it drops superseded text by definition, so its
  0.00 correction recall comes from lost history, not from wrong values.
- Calibration maps status to fixed probabilities (verified 0.9, hypothesis 0.3).
  Those numbers are a choice, not a fit.
- `external` vs `self_report` and `origin` are labels the writer supplies. The
  attributed-claims residual applies: author and origin are claims, not
  authentication. A writer who forges two origins can verify a falsehood.
- Projection is about 6.7x larger because unverified claims and conflicts are
  shown. A prompt budget policy is not designed.
- Ties (2 for, 2 against) stay unverified; there is no tie-break or expiry.
- Functional continuity only. Nothing here speaks to subjective consciousness.

## Failure cases to fix before rollout

1. Forged origins (above). Needs the #584 actor boundary.
2. Evidence-less owner commitments are accepted by construction; the owner flag
   is writer-supplied.
3. No policy for an owner who is wrong: the commitment is protected, but
   nothing flags that evidence contradicts it.

## Recommendation: conditional go for a shadow-mode pilot

Go: run the reducer in shadow mode (compute and compare, never inject) on real
claim logs. No-go for production projection until origin authentication
(#584) exists and the shadow run shows false promotion near zero on real data.
