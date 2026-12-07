# Design: fovea code-map runner and opt-in work tool (Slice 1a)

## Components

1. **Sandboxed runner (`src/work/fovea.ts`)**:
   - Validates configured `binary` (must be an absolute path to an executable file; fails closed if absent or invalid; no PATH lookup or download).
   - Validates request arguments: `action` in `sketch | focus | impact`, `tokens` integer in `256..4000` (default `900`), `query` non-empty `<= 256` chars with no leading `-` or control chars (for `focus`), `base` matching strict git-rev syntax with no leading `-` or `..` (for `impact`).
   - Verifies `tmp` is not a symlink, builds env via `sanitizedEnv` (`TMPDIR = tmp`, `FOVEA_GIT_UNTRACKED_CACHE=0`, `GIT_OPTIONAL_LOCKS=0`, plus extra hints `FOVEA_MAX_FILES` from `maxFilesHint` and `NODE_OPTIONS=--max-old-space-size=<mb>` from `maxMemoryMb`), builds argv via `sandboxCommand({ writableRoots: [tmp], denyReadRoots, allowNetwork: false }, argv, sandboxBinary)`, and runs under `spawnSession` with an enforced wall-time deadline, sampled process-group RSS watchdog, and hard `captureChars` cap.
   - **Enforced bounds vs. caveats**: Slice 1a enforces the sandbox write/network boundary (`writableRoots: [tmp]`, read-only work tree, no network), wall-time deadline with an independent outer settle bound, captured output character cap (`captureChars`), and a **sampled** process-group RSS memory limit (`ps -axo pgid=,rss=` polled every ~100 ms; stops the process group with `stopAndProve` and returns `"Error: code_map exceeded the memory limit (sampled)..."` when RSS exceeds `maxMemoryMb`). Because RSS enforcement is sampled, a sharp allocation burst between samples can transiently overshoot before being stopped; `NODE_OPTIONS=--max-old-space-size` is kept as an extra V8 hint, and `FOVEA_MAX_FILES` is an advisory env hint.
   - **Cessation honesty & descendant cleanup**: both on timeout/memory-limit/abort AND after a normal parent exit, `runFovea` runs `handle.stopAndProve()` under an independent outer settle bound so neither lingering descendants nor a stalled handle can leak or hang the tool; it never returns success or claims `"stopped"` unless `proven === true`, and keeps the handle in the tool's `active` set when cessation is unproven or fails so `stopAll()` continues supervising it.
   - **Untrusted framing**: frames both success output and nonzero-exit child output as untrusted navigation text (`[untrusted code-map output: ...] ... [/untrusted code-map output]`), escaping any embedded closing marker.

2. **Opt-in work tool (`src/work/tools.ts`)**:
   - Adds optional `codeMap?: FoveaConfig` on `WorkToolsInput` (off by default). When omitted or `enabled !== true`, `definitions` and execution are unchanged.
   - When enabled, exposes `code_map` (`action`, `query?`, `base?`, `tokens?`), tracks active handles in `stopAll()`, and routes calls through `runFovea`.

## Open Decision (Before Slice 2)

1. **Supply-chain approval**: Provisioning any third-party package (such as pinned `@monotykamary/fovea` and `@ast-grep/cli` with `--ignore-scripts`) into the work lane is a supply-chain decision that requires explicit council/owner approval before Slice 2 starts. Slice 1a adds no dependencies or lockfile changes.
2. **Sampled RSS limitation**: The Slice 1a memory limit is sampled (~100 ms interval via `ps`), so a short burst between samples can overshoot before termination; stricter kernel-level enforcement (e.g., cgroup / rlimit where supported by the host) may be added if needed for untrusted high-burst workloads.

## Rollback Plan

`codeMap` defaults to off and adds no database migrations, config migrations, or dependencies. Roll back by omitting `codeMap` (or setting `enabled: false`) or reverting the commit with `git revert`.
