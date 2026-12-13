# Hindsight session wrap-up

A coding session already ends with a wrap-up, and its raw transcript is also retained into the
project's Hindsight bank (`retainSessions`, on by default) and extracted in `concise` mode. The
wrap-up is then only the tail of a long transcript, so the decisions it states compete with
everything else in the session and what survives extraction depends on compression rather than on
what the agent chose to keep.

`src/memory/hindsight-wrapup.ts` and `scripts/hindsight-wrapup.ts` write the wrap-up as **one**
document instead, so the project bank gets what the agent decided was worth keeping.

## Status: the writer and the experiment's record

This change is the **manual writer** and the **record** of the experiment that decides the next
step. The writer formats and sends the document; it does not yet call itself at session end. The
record holds the per-session counts and states a decision; neither measures anything by itself, and
nothing is turned off here: `retainSessions` stays as it is.

Still to gather, and **not** evidenced by this change:

- a real wrap-up ingested into a live bank and read back;
- that the server replaces a document written twice with the same `document_id` (the client sends
  the same id; what the server does with it is the server's behaviour, which no mock can show);
- that a decision stated only in a wrap-up is cited by the `Key decisions` page after the next
  scheduled refresh;
- the 20-session comparison and the retain cost per session.

The measurements are none of them code the writer can produce; the part of #674 that can land is the
record the experiment is read from. `src/memory/hindsight-wrapup-sample.ts` and
`scripts/hindsight-wrapup-sample.ts` record that record: the per-session counts, the share computed
from them, whether the sample is yet the 20-session, 14-day experiment, and the decision line. They
still measure nothing themselves — a human or an agent reads the transcript beside the wrap-up and
enters the counts — and they turn nothing off: transcript retention stays on (`retainSessions`
unchanged) until the counts that *The experiment* asks for exist and the agent decides on them.

## The document

Written by the agent at the end of a session, in English, with these fixed sections (in this
order):

```markdown
## Decisions made and why
## What shipped
## Open work
## Owner corrections
## Claims needing verification
```

- `Decisions made and why` states the decision and its reason, not just the change.
- `What shipped` names the issue and pull request numbers.
- `Open work` is what the session leaves undone.
- `Owner corrections` records where the owner corrected the agent.
- `Claims needing verification` marks what the session asserted but did not check.

A section that is missing, present but empty, or out of the fixed order refuses the whole write. A
partial record reads as "the agent checked and found nothing" when in fact the section was never
written, which is worse than not writing the wrap-up at all; out-of-order sections make two
sessions' wrap-ups hard to diff.

## Ingest

```sh
bun scripts/hindsight-wrapup.ts --bank <bank> --session <session-id> --file wrapup.md
# or pipe it on stdin
```

This targets the same write the plugin's `hindsight_ingest_document` is documented to perform:
`POST /v1/default/banks/<bank>/memories` with `context: "ingested document"`, `strategy:
"document"` and the `wrapup` tag. The equivalence itself is **not** verified from this repository —
the plugin source is not here and no mock can show what it sends — so it rests on the plugin's
documentation and on the bank accepting the document. The client config is
`~/.hindsight/coding-agent.json` (`apiUrl`, `apiToken`).

The **document id is `wrapup-<session-id>`**, keeping the session id verbatim. Writing the wrap-up
again for the same session addresses the same document instead of adding a second one; whether the
server replaces it is the behaviour still to verify (see *Status*). The id is not folded or
lowercased: `sess-a_b` and `sess-a-b` are different sessions, and folding them would make one
session's wrap-up silently replace the other's. The runtime's own ids
(`channel-<channelId>-<agentId>-<uuid>`, with `work:`/`remote:`/`ambient:` channels) carry `.` and
`:`, so those are allowed; path separators and `..` are refused rather than sanitised.

### Queued is not retained

The retain requests completion (`async: false`) and the call is bounded by a finite deadline
(`DEFAULT_RETAIN_TIMEOUT_MS`, overridable per call). There are three outcomes:

| Outcome | Meaning |
|---------|---------|
| `ok` | the server answered the retain itself and counted a stored item (`items_count` >= 1); a status alone is not enough |
| `queued` | after the failure checks: the server accepted the write without confirming it (a 202, an operation id, a pending status, `async: true`), so the document is **not** yet known to exist and must not be counted until that operation reports success |
| `error` | an incomplete wrap-up, a missing config, a non-2xx status, an absent or unreadable body (`reason: "unreadable-body"`), a body that states no status and no success (`reason: "unconfirmed"`), a failure status or `success: false` even when an `operation_id` is present (`reason: "status-failed"` / `"success-false"`), a body with no numeric `items_count` (`reason: "no-item-count"`), or one that stored no item (`reason: "no-items"`), a stalled request (`reason: "timeout"`) or a connection failure |

A terminal failure is decided **before** the queue branch: `{"status":"failed","operation_id":"op-1"}` and
`{"success":false,"operation_id":"op-2"}` name the operation they failed under, and reading that id as
"accepted, not done" would record a write that already failed as pending-with-operation. A failure
`status` (`failed`, `failure`, `error`, `cancelled`, `canceled`, `aborted`, `rejected`) or
`success: false` is therefore `error`, and the operation id is not reported.

After that, a 202, any remaining response carrying `operation_id`, any pending `status`, and any body
with `async: true` is `queued` — with the operation id when there is one — never `ok`. `{"success":true,"async":true,
"operation_id":null}` is the shape a live bank returned for an accepted-but-not-processed write: the
server took the work and did not report it done, and the `success` alongside it says only that the
request was accepted.

Hindsight 1.2.0 answers a synchronous retain with no `status` at all:
`{"success":true,"bank_id":…,"items_count":1,"async":false,"operation_id":null}`. That is the body the
live server returns for a stored document. `ok` needs a numeric `items_count` of at least one
**whichever shape the body has** — with or without a `status`: `{"status":"ok"}` and
`{"status":"completed","items_count":0}` are `error` (`reason: "no-item-count"` / `"no-items"`), because
a status says the request was answered, not that a document exists. `success: true` alone, or with
`items_count: null`, is `error` too: a wrap-up that may not exist must not be counted as retained. A body that cannot be
read (empty, non-JSON, or stalled past the deadline), or that says neither `status` nor `success`, is
`error` too. The CLI exits 0 only on `ok`, and prints the reason otherwise.

A `--file` that cannot be read is reported as `{"outcome":"error","reason":"file-unreadable"}` and
exit 1, like every other failure: the CLI prints one JSON outcome per run, so it never unwinds an
`ENOENT` as a stack trace.

Piped stdin is read to its end under a deadline too (`--stdin-timeout-ms`, default
`DEFAULT_STDIN_TIMEOUT_MS`). A stdin that is opened and never written or closed cannot hold the CLI
open: it reports `stdin-timeout` and exits 1.

### The session-end contract

`retainWrapup` never throws. An incomplete wrap-up, an unusable session id, a missing config, a
failed request and a stalled service all come back as `outcome: "error"` with a `reason`, so the
caller can end a session without a try/catch and without hanging on a host that never answers. Log
lines carry bank, outcome, document id, operation id and reason only: never the token.

## The experiment before anything is turned off

Transcript retention stays **on for 14 days**. For a sample of **20 sessions**, read the retained
transcript and its wrap-up side by side and record, per session:

| Field | Meaning |
|-------|---------|
| `ownerCorrectionsInTranscript` | corrections the owner gave in the session |
| `ownerCorrectionsInWrapup` | how many of those the wrap-up states |
| `decisionsInTranscript` | decisions the session reached |
| `decisionsInWrapup` | how many of those the wrap-up states |
| `retainCost` | what the turn's transcript retain cost for that session |
| `wrapupOutcome` | `ok`, `queued` (with operation id) or `error`, so a wrap-up that never landed is not counted as one |

Record the **counts**, not a summary: the point is to be able to recount them from the table. The
share of owner corrections and of decisions that reach the wrap-up is what decides the next step.

```sh
# one row per session; a second reading of the same session replaces its row, it does not add one
bun scripts/hindsight-wrapup-sample.ts record --sample sample.jsonl --session <session-id> \
  --sampled-at 2026-12-01 \
  --owner-corrections-in-transcript 2 --owner-corrections-in-wrapup 1 \
  --decisions-in-transcript 4 --decisions-in-wrapup 3 \
  --retain-cost 1200 --wrapup-outcome ok

# the counts, the share, the table they came from and whether the experiment is ready yet
bun scripts/hindsight-wrapup-sample.ts report --sample sample.jsonl
```

The record refuses what would make the table not recountable rather than storing it: a wrap-up that
states more corrections or decisions than the session held (a transcription error, and one that
flatters the wrap-up), a count that is not a whole number, an empty count flag (an unset shell
variable is an unknown, not a `0`), a day the calendar does not have (`2026-02-31` is a typo, not
3 March), a row with no unit for its cost, a sample that mixes units (a total in two units is no
total), a duplicated or blank line, and a session id no wrap-up could be keyed on. A share is
`null`, not `0`, when the sessions held nothing to compare. A rewrite goes through a temporary file
renamed over the sample, so a run interrupted mid-write leaves the previous rows readable.
`retainCost` is in `tokens` by default (`--retain-cost-unit usd` for a ledger figure), and it is
counted for **every** sampled session, landed wrap-up or not: turning transcripts off saves that
cost whether or not a wrap-up landed. `record` creates the file; `report` and `decide` refuse a path that does
not exist rather than printing a 0-session sample for a mistyped one.

The experiment is `ready` at 20 rows, at least 20 of them `ok`, spanning at least 14 calendar days. A
`queued` or `error` wrap-up is **not** compared as one: it may not exist, and scoring it as a miss
would decide the experiment on a failed write rather than on what the wrap-up kept.

## The agent decides

After the experiment, the agent that wrote the wrap-ups reads its own comparison and decides
whether to keep or turn off transcript retention for the banks it works in. `retainSessions: false`
is a per-bank setting: git ingest, pages and the memory tools keep working. The owner is not a
gate.

The decision is reversible, and the agent records it, the numbers behind it and the date in its
next wrap-up under `Decisions made and why`. `scripts/hindsight-wrapup-sample.ts decide --sample
<file> --decision off|keep --date <YYYY-MM-DD>` prints that line, with the counts and what is lost;
it refuses a decision the sample does not support (not yet `ready`, judged on the rows' own 14-day
window rather than on their totals) and a date that is not one, and it does not itself edit
`retainSessions`.

## What turning transcripts off loses

State this in the decision:

- dialogue-only decisions and owner corrections that the agent did not write down;
- sessions that end abruptly and never reach a wrap-up.

If the second matters, evaluate a hook that retains only the owner's own messages (small, and the
most valuable part) instead of the whole transcript.

## Not in scope

Changing how the plugin extracts memory on the server, and per-agent identity memory: the project
bank is project knowledge.
