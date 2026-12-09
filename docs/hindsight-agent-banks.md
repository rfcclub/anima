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

- **After a completed reflection**, the sweep retains one conclusion to the agent's own bank.
  `context: "lucid dream reflection"`, tag `lucid-dream`.
- **After a proposal-review verdict that landed on GitHub**, the consumer retains the verdict and its
  short conclusion once to the agent's own bank and once to the colony bank.
  `context: "proposal review verdict"`, tag `review-verdict`.

Only the conclusion goes, never the transcript: a reflection is cut at a line boundary
(`MAX_CONCLUSION_CHARS`), and a review body is reduced to the prose after its `Reviewer:` signature
and verdict line. Retain mode is `concise`.

## Opt-in, failure-soft, silent about content

- **Opt-in per agent** through `memory.hindsightBank`. Without it nothing is called and no network
  call is made — a room that has not opted in behaves exactly as before.
- **Failure-soft:** `retainConclusion` and `retainVerdict` never throw. A Hindsight outage, a stalled
  service (`DEFAULT_RETAIN_TIMEOUT_MS`) or a missing client config comes back as an `error` outcome,
  is logged, and never changes a sweep's or a review's outcome.
- **Bank routing is enforced**, not trusted: a bank that is not `anima-<agent>` (with an optional
  pilot suffix) or that starts with `coding-agent::` is refused before any network call, so a
  reflection for agent A can never be retained into agent B's bank or into the repository bank. The
  colony layer accepts only `anima-colony`.
- **Never logs content:** log lines carry agent, bank, outcome, latency and reason only — never the
  conclusion, the review text or the token.

Credentials come from the existing Hindsight client config (`~/.hindsight/coding-agent.json`,
`apiUrl` and `apiToken`), read on every call and never logged.

## Pilot

Roll out one agent at a time: set `memory.hindsightBank: anima-<agent>` in that agent's room
config, and leave every other room unchanged. A room without the setting makes no network call.
