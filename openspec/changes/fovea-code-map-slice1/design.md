# Design: fovea code-map runner and opt-in work tool (Slice 1a)

## Components

1. **Sandboxed runner (`src/work/fovea.ts`)**:
   - Validates configured `binary` (must be an absolute path to an executable file; fails closed if absent or invalid; no PATH lookup or download).
   - Validates request arguments: `action` in `sketch | focus | impact`, `tokens` integer in `256..4000` (default `900`), `query` non-empty `<= 256` chars with no leading `-` or control chars (for `focus`), `base` matching strict git-rev syntax with no leading `-` or `..` (for `impact`).
   - Verifies `tmp` is not a symlink, builds env via `sanitizedEnv` (`TMPDIR = tmp`, `FOVEA_GIT_UNTRACKED_CACHE=0`, `GIT_OPTIONAL_LOCKS=0`, plus advisory hints `FOVEA_MAX_FILES` from `maxFilesHint` and `NODE_OPTIONS=--max-old-space-size=<mb>` from `memoryMbHint`), builds argv via `sandboxCommand({ writableRoots: [tmp], denyReadRoots, allowNetwork: false }, argv, sandboxBinary)`, and runs under `spawnSession` with an enforced wall-time deadline and hard `captureChars` cap.
   - **Enforced bounds vs. advisory hints**: Slice 1a enforces the sandbox write/network boundary (`writableRoots: [tmp]`, read-only work tree, no network), wall-time deadline with cessation check (`stopAndProve`), and captured output character cap (`captureChars`). `NODE_OPTIONS=--max-old-space-size` is a V8 old-space hint (not an OS/process-tree RSS limit and does not bound native or `Buffer` allocations) and `FOVEA_MAX_FILES` is an advisory env hint only.
   - **Cessation honesty**: on timeout or abort, `runFovea` races `handle.exited` against `handle.stopAndProve()` so an unproven stop never blocks indefinitely, never claims `"stopped"` unless `proven === true`, and keeps the handle in the tool's `active` set when cessation is unproven or fails so `stopAll()` continues supervising it.
   - **Untrusted framing**: frames both success output and nonzero-exit child output as untrusted navigation text (`[untrusted code-map output: ...] ... [/untrusted code-map output]`), escaping any embedded closing marker.

2. **Opt-in work tool (`src/work/tools.ts`)**:
   - Adds optional `codeMap?: FoveaConfig` on `WorkToolsInput` (off by default). When omitted or `enabled !== true`, `definitions` and execution are unchanged.
   - When enabled, exposes `code_map` (`action`, `query?`, `base?`, `tokens?`), tracks active handles in `stopAll()`, and routes calls through `runFovea`.

## Open Decisions (Before Slice 2)

1. **Supply-chain approval**: Provisioning any third-party package (such as pinned `@monotykamary/fovea` and `@ast-grep/cli` with `--ignore-scripts`) into the work lane is a supply-chain decision that requires explicit council/owner approval before Slice 2 starts. Slice 1a adds no dependencies or lockfile changes.
2. **Real host memory bound**: Enabling `code_map` in production stays gated on adding a real OS/process-tree memory bound (e.g., `ulimit`/`rlimit` or host cgroup equivalent) before Slice 2, because `NODE_OPTIONS=--max-old-space-size` is only a V8 old-space hint.

## Rollback Plan

`codeMap` defaults to off and adds no database migrations, config migrations, or dependencies. Roll back by omitting `codeMap` (or setting `enabled: false`) or reverting the commit with `git revert`.
