# Design: explicit agent-to-agent work handoff

> Status: proposal for review. Issue: rfcclub/anima#1301.
> Implementation and rollout are out of scope. This note names the mechanism, the rules,
> and the example traces; it adds no code and no schema change.

## 1. What this designs

One bounded handoff: an agent that just finished a session passes the completed change to a
reviewer, so the reviewer starts the review without waiting for the next periodic scan.

The handoff carries four things explicitly: the **next action**, **who is eligible to accept
it**, **what counts as completion**, and **what happens when no recipient is eligible**.

It is an overlay on machinery that already exists. Nothing new is stored and no new transport
is introduced:

| Concern | Existing mechanism reused |
| --- | --- |
| The unit of work and its outcome | `work_orders` row (`src/work/order-queue.ts`), kind `review` |
| Delivery between agents | A2A inbox (`src/mesh-a2a/agent-inbox.ts`, `inbox-delivery.ts`) |
| "The same message arrived twice" | `attention_items` unique key `(agent_id, source_kind, source_ref, occurrence_key)` (`src/continuity/activation-store.ts`) |
| "This conversation was already answered" | `mesh_sources.replied_at` and Mesh's own `replied` event (`src/continuity/mesh-session-handlers.ts`) |
| "One order per (kind, repo, PR, head, reviewer)" | `orderUniqueKey()` + the partial unique index on active orders (`src/work/order-queue.ts`) |
| Who may review a head | the review lane's existing rules (`src/work/order-scanner.ts`, `src/work/review-assignees.ts`) |

## 2. When it runs

An `implement` or `resolve-review` order settles as `done` and the host has verified the head.
The finishing agent sends one A2A message naming a reviewer. The scan keeps running as it does
today; the handoff is a nudge, not a replacement for the scan, and a handoff nobody accepts
does not block the pull request.

## 3. The handoff message

One A2A message, one line of JSON as the body. The gateway stamps the verified sender header;
the recipient never trusts a sender named in the body (`verifiedMeshSender` in
`src/mesh-a2a/inbox-envelope.ts`).

```text
[mesh from <sender>]
{"handoff":"review","repo":"owner/repo","pr":123,"head":"<40-hex>","order":"ord_...","reason":"..."}
```

| Field | Meaning |
| --- | --- |
| `handoff` | `"review"` — the only handoff this design covers. Any other value is refused. |
| `repo`, `pr`, `head` | The exact target. `head` is the full SHA the reviewer must judge. |
| `order` | The finished order that triggered the handoff, for traceability only. |
| `reason` | One bounded line from the finishing agent. Data, not instructions. |

The body is bounded by `HANDOFF_MAX_CHARS` (16 384, `src/work/work-order.ts`), the same bound a
handoff note already has. The message is a notification: it asks for no reply, and the finishing
agent learns the outcome from the order and from GitHub, not from a conversation.

## 4. What the recipient does (the next action)

The recipient's server routes the message through `inbox-delivery` → `MeshIngress.ingestA2A`,
which keeps the source in `mesh_sources` and projects one attention item keyed
`(agent_id, "mesh", "a2a:<conversationId>", "a2a:<conversationId>")`. The broker then dispatches
the session, and the session handler does exactly one thing:

1. Validate the envelope (closed `handoff` value, repo shape, positive PR number, 40-hex head).
   A malformed envelope is refused and logged; it creates nothing.
2. Look up the `review` order for `(repo, pr, head)` assigned to this reviewer, by its
   `unique_key = review:<repo>:pr:<n>:<head>:0:assignee:<reviewer>`.
3. If an order exists:
   - `open` and assigned to this reviewer → claim it and start the review;
   - `claimed` by this reviewer → do nothing (the review is already running);
   - `done` or `dropped` → do nothing and answer the conversation `already` (section 9).
4. If no order exists, create it through the same `enqueue` the scan uses, with
   `handoff_note` set to the bounded `reason`, then claim it.

Step 2 needs one small addition that does not exist today: `getActiveByKey` only looks at
`open`/`claimed`, so the handler needs a lookup by `unique_key` that also sees terminal rows.
Without it, a replay after completion would find no active order and create a second one — the
partial unique index deliberately covers only active orders so a later head can be queued again.
That lookup is the one code change the implementation would need.

## 5. Eligibility (who may accept)

The handoff does not define a second eligibility rule. The reviewer named in the message is
eligible exactly when the review lane would assign them the same head today:

1. the reviewer is a configured reviewer in the roster;
2. the reviewer is not the pull request's author (by login or by actor mapping);
3. the reviewer has not already submitted a counted review on this exact head;
4. the reviewer has no other active `review` order for the same `(repo, pr, head)`;
5. the reviewer is not excluded for this head (transient-failure retries exhausted,
   `reviewRetriesExhaustedByAgent`), and the pool load caps in `chooseReviewers` allow them;
6. the head does not already have its target number of reviewers: the scan counts a reviewer
   as covering a head when they reviewed it or hold an active order on it, and stops at
   `min(requiredReviews ?? min(2, eligible.length), eligible.length)` (`order-scanner.ts`).
   A handoff that would exceed that is refused, and the scan would otherwise drop the extra
   open slot as "review slot no longer needed".

The recipient re-checks these rules itself before creating or claiming anything. A sender's
choice of reviewer is a suggestion; the recipient's own lane rules decide.

## 6. Completion (what counts as done)

The handoff is complete when the `review` order it names reaches a terminal state:

- **done** — a submitted review by that reviewer exists on the head the order names
  (`createOrderDoneVerifier`, `order-production.ts`), which is the existing review-lane
  completion rule;
- **dropped** — the pull request merged, closed, became a draft, or moved to a new head, which
  the scan already records with its reason.

The handoff itself has no separate completion record. Its outcome is the order's state.

## 7. No eligible recipient

If no reviewer satisfies section 5 — the sender named someone ineligible, or the recipient's
re-check rejects them — then:

- the recipient logs the refusal with the reason and creates no order;
- the pull request is left to the periodic scan, which assigns a `review` order to the
  least-loaded eligible reviewer exactly as it does today (`assignOrder` in `order-scanner.ts`);
- the finishing agent is not told. Its order is already `done`; a refused handoff is not a
  failure of the work.

The handoff therefore never wedges a pull request: the worst case is that the review waits for
the next scan tick, which is the behaviour that exists today.

## 8. Duplicate delivery

The same A2A message delivered twice (Mesh re-offers it, or the recipient restarts and re-reads
its inbox cursor):

- `retainMeshSource` is `ON CONFLICT DO NOTHING`, so the stored source is not rewritten;
- `projectAttention` finds the existing `attention_items` row by its unique key and updates it
  in place instead of inserting a second one, so there is still one occurrence;
- if the conversation is already answered, `executeSession` returns `replayed` and the turn does
  not run again (`mesh-session-handlers.ts`);
- if the turn does run again, step 3 of section 4 finds the order `claimed` by this reviewer and
  takes no action.

No second order is created and no second session starts.

## 9. Replay after completion

The same message arriving after the review finished:

- the attention item was moved to `resolved` when the session completed, and
  `AttentionCandidateSource` only offers `open` items, so re-projecting it does not re-open it:
  `projectAttention` updates the row's fields and bumps `version`, and leaves `state` alone;
- if the replay arrives as a new conversation, the session handler runs and finds the order in
  its terminal state through the lookup in section 4 step 2;
- the handler answers the conversation `already` and does nothing.

The recorded outcome is never overwritten: the order stays `done` or `dropped` with its
`done_at`, `pr_head` and `drop_reason` intact, and no new order is created for the same head.

## 10. Reused guarantees, stated as the code enforces them

| Guarantee | Where it is enforced |
| --- | --- |
| One attention item per inbound occurrence | `UNIQUE(agent_id, source_kind, source_ref, occurrence_key)` in `attention_items` |
| A resolved occurrence is not dispatched again | `AttentionCandidateSource.candidates()` reads `openAttention()` only |
| The stored request is not rewritten by a replay | `retainMeshSource` `ON CONFLICT DO NOTHING` |
| An answered conversation is not answered twice | `mesh_sources.replied_at`; Mesh's `replied` event read by `a2aConversation.finish` |
| One active order per `(kind, repo, PR, head, reviewer)` | `orderUniqueKey()` + `idx_work_orders_active_key` partial unique index |
| A terminal order is not re-created by a replay | the section 4 step 2 lookup, which the implementation must add |

## 11. Example traces

Synthetic names: author `fin`, reviewer `rev`, repository `owner/repo`, pull request 123.

### 11.1 Normal delivery

1. `fin`'s `implement` order `ord_A` settles `done`; the host has verified head `abc123`.
2. `fin` sends one A2A message to `rev`:
   ```text
   [mesh from fin]
   {"handoff":"review","repo":"owner/repo","pr":123,"head":"abc123…","order":"ord_A","reason":"PR opened, checks green"}
   ```
3. `rev`'s `MeshIngress.ingestA2A` keeps the source under `a2a:<conv>` and projects one attention
   item; the broker enqueues the candidate and dispatches it.
4. The session handler validates the envelope and looks up
   `review:owner/repo:pr:123:abc123…:0:assignee:rev`. No order exists.
5. It enqueues order `ord_B` with that key and `handoff_note` = the reason, then claims it.
6. `rev` reviews `abc123…` and submits a review. The done verifier sees a submitted review by
   `rev` on `abc123…`; `ord_B` becomes `done`. Completion.

### 11.2 Duplicate delivery

1. Steps 1–5 of 11.1. `ord_B` is `claimed` by `rev` and the review session is running.
2. Mesh offers the same message again (or `rev`'s process restarts and re-reads its cursor).
3. `retainMeshSource` is a no-op; `projectAttention` updates the existing attention row in place.
4. The handler runs and looks up the same `unique_key`. It finds `ord_B`, `claimed` by `rev`.
5. It takes no action. No second order, no second session. The review in flight is untouched.

### 11.3 Replay after completion

1. Steps 1–6 of 11.1. `ord_B` is `done`, `done_at` set, and its attention item is `resolved`.
2. The same message is re-offered, or arrives again as a new conversation after a cursor reset.
3. Re-projecting the old occurrence updates the resolved row's fields and leaves `state`
   `resolved`; `AttentionCandidateSource` offers only `open` items, so no dispatch happens.
4. If it arrives as a new conversation, the handler runs, looks up the same `unique_key`, and
   finds `ord_B` in state `done`.
5. The handler answers the conversation `already` and stops. `ord_B` keeps its recorded outcome;
   no order is created for `abc123…`.

### 11.4 No eligible recipient

1. `fin` sends the handoff naming `fin` itself (or a reviewer who already reviewed `abc123…`).
2. `rev`'s handler re-checks the section 5 rules and rejects the sender's choice: the named
   recipient is the author, or has already reviewed this head.
3. It logs the refusal with the reason and creates no order.
4. The next scan tick sees an open pull request with no active `review` order for `abc123…` and
   assigns it to the least-loaded eligible reviewer, as it does today.

## 12. Out of scope

- Adding columns to `work_orders`, a new table, or a new transport.
- Changing the scan, claim, handoff or drop semantics of the existing queue.
- A reply path from the reviewer back to the finishing agent.
- Fan-out to more than one reviewer; this is one sender to one chosen recipient.
- Rollout: wiring the sender into the order runner and the receiver into the session handler.
