# Proposal: the orchestrator writes a work order

Source issue: `rfcclub/anima#917` (intent approved). Adds `anima work orders create`, the write path the intent's
orchestrator role needs. One subcommand over the existing `WorkOrderQueue.enqueue`, plus a shared input validator so
parse-time and write-time validation cannot drift. No schema, state or claim change.
