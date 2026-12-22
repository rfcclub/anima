# Design: silent tool-argument repairs from near-misses

## Overview

Introduce a self-contained module `src/work/arg-repairs.ts` and wire it transparently around `LoopHostTools` in `src/work/executor.ts` (`loopAdapter`), gated behind an explicit opt-in work-profile flag `silentToolRepairs` (default `false`). Keep wiring hunks in existing `src/work/*` and `src/mesh-jobs/config.ts` files minimal.

## Components

1. **Schema Digest (`toolSchemaDigest`)**:
   - Canonicalizes `{ name, parameters }` with deterministically sorted object keys and hashes via SHA-256.
   - Any change to declared parameter names, required keys, types, or enum values produces a new digest and invalidates prior repairs for that tool.

2. **Shape Classifier (`classifyShapeDefect` & `matchesShapeRejection`)**:
   - Inspects parsed JSON arguments against `ProviderToolDefinition.parameters`.
   - Recognizes only deterministic, unambiguous invocation-shape defects (no fuzzy/Levenshtein guessing in v1; fuzzy matching is a later, separately approved step):
     - **Unknown key (`key`)**: an undeclared key when a declared key is absent and the undeclared key uniquely matches exactly one missing declared key via case/separator/camelCase normalization (e.g., `oldString` -> `old_string`, `Path` -> `path`, `old-string` -> `old_string`).
     - **Wrong enum value (`enum`)**: a string value for a declared `enum` property that is not in `enum` and uniquely matches exactly one declared enum member via case/separator/camelCase normalization (e.g., `"open-pr"` / `"openPr"` / `"OPEN_PR"` -> `"open_pr"`).
     - **Near-miss path form (`path-form`)**: a declared path parameter carrying a `file://` URI prefix or an explicit redundant work-tree prefix strictly inside `workTree` (normalized to an in-tree relative path only when unambiguous).
   - **Ambiguity refusal**: zero or multiple matches return `null` (refused; nothing learned or applied).
   - **Rejection matching & semantic exclusion**: a candidate is recorded ONLY when the tool returns an exact structured validation rejection imported from the dependency-free `src/work/tool-errors.ts` module (`WORK_KEY_ERRORS`, `formatUnknownPublishAction`, `formatInvalidPathForm`, or `formatShapeRejection`) matching the call's actual defect (`tool`, `field`, and rejected value). Missing files (`ENOENT`) and non-zero exits are always semantic failures and never learnable, even with a path-form-looking value. In `src/work/tools.ts`, existing error literals and non-`file://` paths behave unchanged; the only behavior change in work tools is that `file://` URI paths fail fast at validation via `formatInvalidPathForm` instead of spawning a shell for `ENOENT`.

3. **Bounded Local Store (`RepairTable` / `FileRepairStore`)**:
   - Scoped strictly per `(repo, agent, catalogId)` at `<workRootBase>/<owner>/<repo>/repairs/<agent>/<catalogId>.json` with mode `0o600` (resolved via `repairBaseDirForWork(work.root)` from `WorkStore`'s `<workRootBase>/<owner>/<repo>/<workId>` layout; or in-memory for tests). Never shared across repositories, agents, or tenants.
   - Documented human-editable JSON format (schema version `1`):
     ```json
     {
       "version": 1,
       "agent": "finn",
       "catalogId": "work-tools",
       "maxEntries": 100,
       "entries": [
         {
           "id": "rep-...",
           "tool": "edit",
           "schemaDigest": "<sha256>",
           "kind": "key",
           "field": "old_string",
           "spilled": "oldString",
           "declared": "old_string",
           "disabled": false,
           "hits": 2,
           "evidence": {
             "fingerprint": "<sha256>",
             "errorKind": "missing-required-key",
             "recordedAt": "2026-12-06T00:00:00.000Z",
             "workId": "w..."
           }
         }
       ]
     }
     ```
   - Bounded by `maxEntries` (default 100); oldest unused entry evicted at capacity.
   - Operator controls: `list()`, `disable(id)`, `enable(id)`, `remove(id)`, `pruneForSchemas(digests)`, plus direct manual editing of the documented version-1 JSON file.
   - Concurrency & corruption safety: `FileRepairStore` performs lock-free synchronous read-modify-write with atomic temp-file rename. Within a single daemon process, synchronous I/O prevents interleaving across work sessions and preserves distinct entries, while atomic rename prevents torn JSON on disk. Across separate OS processes, writes are last-writer-wins (no cross-process file lock in v1). On read, the file header (`version`, `agent`, `catalogId`) and every row field/type are validated; corrupt JSON, unknown versions, header/row mismatches, or a stored row whose `declared` target disagrees with the single correction derived from the current schema are quarantined to `<name>.corrupt-<ts>.json` rather than silently overwritten or applied.

4. **Silent Wrapper & Observable Metrics (`wrapToolsWithArgRepairs`, `formatRepairMetrics`)**:
   - Leaves `tools.definitions` untouched and modifies no prompts or `AGENTS.md`.
   - On a call with an unambiguous shape defect:
     - Looks up enabled repairs matching `(tool, schemaDigest, kind, field, spilled)`.
     - If exactly one enabled repair matches and its `declared` value equals the single correction derived from the current schema: applies it once, executes the repaired call through the exact same underlying tool executor (`tools.executeWithOutcome` when provided, carrying the real out-of-band exit/timeout/abort/error `ok` boolean so stdout text is never mistaken for process status; falling back to `isToolCallSuccess` only for plain `LoopHostTools` without `executeWithOutcome`), preserving sandbox, policy enforcer, and lease/generation guards, increments entry hits and `applied` only when `ok` is `true`, emits a `"tool-arg-repair"` work event carrying the repair details and current metrics, and returns the exact tool result to the model. Post-execute bookkeeping (`recordHit`, `onRepair`, `record`, `onSummary`) is failure-isolated in `try/catch` and surfaced via `bookkeepingErrors` so a telemetry or store failure never hides a real tool result or skips executor cleanup (`stopAll` / `endSession`).
     - If multiple conflicting entries exist: refuses to apply and executes the original call unchanged.
     - If no entry exists yet: executes the original call; only if the rejection matches that exact shape defect (and is not semantic/policy), records the candidate with evidence.
   - Observable reporting: `tool-arg-repair` events include `{ metrics: { repeatedFingerprints, applied, learned } }`, session end emits `"tool-arg-repair-summary"` with the full `RepairMetrics` snapshot when enabled and active, and `formatRepairMetrics(metrics)` formats a single status line.

5. **Work-Profile Opt-In Wiring**:
   - `WorkConfig` / `WorkConfigInput` (`src/work/config.ts`): optional `silentToolRepairs?: boolean` (default `false`).
   - `MeshJobsWorkConfig` (`src/mesh-jobs/config.ts`): optional boolean `silentToolRepairs` in `WORK_KEYS` (default `false`).
   - `ExecutorDeps` / `loopAdapter` (`src/work/executor.ts`), `buildWorkRuntime` (`src/work/runtime.ts`), `createProductionWorkRuntime` (`src/work/production.ts`): plumb `silentToolRepairs` (off by default); when enabled, wrap `tools` with a per-agent/catalog `FileRepairStore` and record `tool-arg-repair` / `tool-arg-repair-summary` events on `WorkStore`.

## Rollback Plan

This change adds no SQLite or database schema migration (the work store schema is unchanged) and defaults `silentToolRepairs` to `false`. To roll back immediately:
1. Set `silentToolRepairs: false` (or omit the key) in the work profile config (`mesh-jobs.json`), which disables all learning and repair application on the next session.
2. Optionally delete the per-repository local JSON file(s) under `<workRootBase>/<owner>/<repo>/repairs/<agent>/<catalogId>.json` (rollback plan: remove `<workRootBase>/*/*/repairs/` across all repositories; no down migration needed since no DB schema changed).
3. Revert the PR commit cleanly with `git revert` if full code removal is desired.

## Limitations

- No fuzzy/Levenshtein matching in v1 (case/separator/camelCase normalization and two deterministic path forms only; fuzzy matching is a later, separately approved step).
- Single-step repair per invocation (no chained multi-hop rewrites).
- Lock-free read-modify-write: safe within one daemon process via synchronous I/O and atomic temp-file rename, with last-writer-wins across separate OS processes (no cross-process file lock in v1).
- First release is off by default until opted into per work profile.
