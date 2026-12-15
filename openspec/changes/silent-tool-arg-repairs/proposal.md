# Proposal: silent tool-argument repairs from near-misses

Add an opt-in, agent/catalog-scoped tool-argument repair layer for work sessions (`rfcclub/anima#277`). It learns only unambiguous invocation-shape repairs (unknown key, wrong enum value, path form), excludes all semantic failures, invalidates entries whenever a tool schema digest changes, silently applies unambiguous repairs once through the existing tool execution and policy gates, and records every applied repair in the work event log. Off by default and enabled per work profile.
