# Proposal: fovea code-map runner and opt-in work tool (Slice 1a)

Add a dependency-free sandboxed `fovea` CLI runner (`src/work/fovea.ts`) using an explicitly configured binary path and wire an opt-in read-only `code_map` tool into `src/work/tools.ts` (off by default). Slice 1a establishes the sandbox, temp-path, timeout, memory/output-cap, validation, and untrusted-framing foundation without adding third-party packages or altering default work sessions.
