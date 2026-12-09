# Agent banks: reflections and review verdicts in Hindsight

Agents reflect (the weekly lucid dream sweep) and review proposals, but those outcomes only reached
each agent's own memory database. Hindsight is the colony's long-term knowledge service, and its
banks are keyed by git repository: harness sessions (Claude Code, Codex) land in
`coding-agent::<repo>`, while the ANIMA agents' own conclusions landed nowhere.

## Three layers, not one bank

| Bank | Holds | Who reads it |
|------|-------|--------------|
| `anima-<agent>` | that agent's own learning: reflections, the outcome of reviewing her own proposals, lessons | her |
| `anima-colony` | collective conclusions: meeting and proposal-review decisions | the colony |
| `coding-agent::<repo>` | harness sessions, which carry private matters | harness sessions only; ANIMA agents never read it |

One bank per agent prevents private content leaking between agents and stops Hindsight's per-bank
observation consolidation blending sixteen agents into one. The repository bank is never a
destination for agent learning.

## What is retained

- **After a completed reflection**, the sweep retains the model's own conclusion to the agent's own
  bank. `context: "lucid dream reflection"`, tag `lucid-dream`.
- **After a review verdict that landed on GitHub**, the consumer retains the verdict and its short
  conclusion to the agent's own bank. A *collective* verdict — a proposal (intent) review of a
  public repository — also goes to the colony bank. `context: "proposal review verdict"` for a
  proposal, `"review verdict"` for an ordinary pull request; tag `review-verdict`.

Only a conclusion goes, never the transcript. A reflection is only eligible through its dedicated
`## Conclusion` section: the sweep asks the model for that section and retains its body, and a
reflection that stated none retains nothing, because the raw answer can echo the private context the
model was shown. A review body is reduced to the prose after its `Reviewer:` signature and verdict
line (and, in the agent bank, cut at a line boundary to `MAX_CONCLUSION_CHARS`). Retain mode is
`concise`.

## Opt-in, failure-soft, silent about content

- **Opt-in per agent, separate from recall.** `memory.hindsightBank` alone is the older
  recall-only pilot and writes nothing. Outbound retaining needs its own consent,
  `memory.hindsightRetain: true`, together with her exact `anima-<agent>` bank. A room that has not
  opted in makes no network call at all, so upgrading an existing recall-only room changes nothing.
- **Failure-soft:** `retainConclusion` and `retainVerdict` never throw. A Hindsight outage, a stalled
  service (`DEFAULT_RETAIN_TIMEOUT_MS`) or a missing client config comes back as an `error` outcome,
  is logged, and never changes a sweep's or a review's outcome.
- **Bank ownership is exact, not a prefix.** Only the canonical `anima-<agent>` is accepted — with
  no prefix or pilot-suffix matching, so `jade` can never write into `jade-x`'s bank — and the name
  `anima-colony` is reserved. A bank starting with `coding-agent::` is refused before any network
  call. The colony layer accepts only the exact `anima-colony`.
- **A collective verdict is decided, not assumed.** Only a proposal (intent) review of a *public*
  repository reaches the colony bank; an ordinary pull-request review, or a verdict on a private or
  unreadable visibility, stays in the agent's own bank.
- **Never logs content:** log lines carry agent, bank, outcome, latency and reason only — never the
  conclusion, the review text or the token.

Credentials come from the existing Hindsight client config (`~/.hindsight/coding-agent.json`,
`apiUrl` and `apiToken`), read on every call and never logged.

## Pilot

Roll out one agent at a time: set `memory.hindsightRetain: true` and
`memory.hindsightBank: anima-<agent>` in that agent's room config, and leave every other room
unchanged. A room without both makes no network call.
