# Proposal: Native work prewalk handoff — retargeted onto master (#276)

Retarget the `prewalk-incarnation-handoff` design (originally `coda/design-276-prewalk-incarnation-handoff` @8f5937b, design.md 17 lines / tasks.md 81 lines on its own branch, never on master) onto `origin/master` @a9e9afcbc602, where PR #910 already shipped the walker→executor swap.

Slice 1 (#910) delivers the swap mechanism. This change is **Slice 2**: the OpenSpec home for the shipped mechanism plus the SC-4 reproducible evaluation harness — fake providers only, no live spend. The old Slices 1–7 are renumbered into #910 (see the shipped-vs-spec mapping table in `design.md`); old Slice 8 (evaluation) becomes this slice. Deviations from the old sandbox-audit receipt design are named explicitly as accepted-as-shipped, not inherited silently.
