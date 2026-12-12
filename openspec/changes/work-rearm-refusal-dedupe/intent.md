# Intent: work-rearm-refusal-dedupe

Source issue: `rfcclub/anima#800`.

## Problem

The reconciler appends a `re-arm-refused` event for the same work on every poll. Measured on the deployed lane, three
works produced 842 identical events each in 14.5 hours and 7,193 since 2026-12-06. Every event carried the same head
and the same reason ("recovery refused: work tree has untracked files, including ignored files"). The refusal is final
until the tree is cleaned or the pull request head moves, so the repeats carry no new information, grow the database
without bound and hide real events in `work_events`.

## Desired Outcome

- A refusal is recorded once per work, head and reason. A repeat of the same triple appends nothing; a new head or a
  new reason appends a new event.
- The refusal stays visible to an operator once, not once a minute.
- The treatment of ignored build artifacts in the recovery tree check is stated explicitly, with a test.

## Non-Goals

- Changing which works are re-armed or the recovery checkpoint rules themselves.
- Deleting any file in a work tree.
