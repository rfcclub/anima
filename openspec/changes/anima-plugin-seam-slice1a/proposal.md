# Proposal: Plugin manifest validation and startup loader (Slice 1a)

Introduce the non-executing foundation of `rfcclub/anima#415`: a pure manifest parser (`src/plugins/manifest.ts`) and a startup plugin loader (`src/plugins/loader.ts`) with caller-supplied directory, allowlist, capability grants, and reserved tool names. Slice 1a establishes strict manifest parsing, canonical entrypoint containment, deny-by-default capability admission, and tool collision rejection without touching `src/work/*`.
