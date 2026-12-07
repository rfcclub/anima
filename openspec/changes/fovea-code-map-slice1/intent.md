# Intent: fovea-code-map-slice1

Source issue: `rfcclub/anima#278` (Slice 1a; approved intent, label `orca:approved`).

## Problem

Work sessions spend many iterations on ad-hoc file exploration, and running an external code-map CLI safely requires strict sandbox, temp-path, timeout, memory, and output-budget enforcement.

## Desired Outcome

Deliver Slice 1a: a sandboxed `fovea` CLI runner (`src/work/fovea.ts`) for a configured binary path and an opt-in read-only `code_map` tool in `src/work/tools.ts` (off by default) supporting `sketch`, `focus`, and `impact` with strict validation and untrusted-output framing.

## Non-Goals

- Provisioning or downloading `@monotykamary/fovea` or modifying `package.json` / lockfiles (deferred to Slice 2 after supply-chain approval).
- Ignore-profile symlink mirrors, `mesh-jobs` profile wiring, reviewer impact injection, or benchmark runs (deferred to later slices).

## Constraints

- Uses the existing work sandbox primitive with `writableRoots: [tmp]` only (read-only work tree), no network, and `TMPDIR` confined to `tmp`.
- Enforces per-call wall timeout (with verified cessation and an independent outer bound), per-call sampled process-group RSS memory limit (with `NODE_OPTIONS` kept as an extra V8 hint), descendant cleanup after normal exit, captured output cap, strict rev/query/budget validation, and untrusted output framing (including on nonzero exits); fails closed when binary is absent. `FOVEA_MAX_FILES` is an advisory hint.

## Success Criteria

- WHEN `runFovea` executes a configured binary THEN it invokes the existing sandbox primitive with `writableRoots: [tmp]` only, no network, `TMPDIR` inside `tmp`, enforced output cap, extra memory/file env hints, cleans up descendants on normal exit, and frames both success and nonzero-exit output as untrusted text.
- WHEN `code_map` receives an invalid action, flag-like query, invalid base rev, out-of-range token budget, or missing/non-absolute binary THEN it fails closed without spawning.
- WHEN a `fovea` call exceeds its wall timeout or sampled RSS memory limit THEN the process group is stopped under an independent outer bound, cessation proof is checked before claiming "stopped", and an unproven stop returns an explicit unproven error while keeping the handle supervised.
- WHEN `codeMap` is not enabled in `createWorkTools` THEN tool definitions remain unchanged; when enabled, `code_map` is offered and routed through the sandboxed runner.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#278, label orca:approved)
Date: 2026-12-07
