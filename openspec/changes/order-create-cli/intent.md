# Intent: the orchestrator writes a work order

Source issue: `rfcclub/anima#917` (approved intent, roles section).

## Problem

The intent names an orchestrator (Aria inside ANIMA) that "turns PR feedback and unfinished attempts into
well-formed orders, and may write orders on behalf of an agent that cannot". No such write path exists. An order can
only come from the periodic scan, the blocked-works migration or a handoff of a claimed order, so an orchestrator
that has decided what an order should say — and who should run it — has nowhere to put it. The design says the
orchestrator "uses the same table and the same `create` function"; that function was missing.

## Outcome

`anima work orders create` writes exactly one order through the same idempotent enqueue the scan uses:

- kind `implement` targets an issue; `resolve-review` and `review` target a PR head;
- the assignee, the priority and the handoff note are the orchestrator's to set, and an omitted assignee leaves the
  order for a free agent in that kind's lane;
- a malformed order is refused at parse time, before a row is written, by the same validator `enqueue` applies;
- a repeated write returns the first order instead of a duplicate, so an orchestrator retry is safe.

## Non-goals

- Letting a model create orders on its own: the scan stays deterministic and model-free; this is the path Aria uses
  when a person or the scan cannot write the order.
- Any new order kind, state or table column.
- Changing claim, pull, handoff or drop semantics.
