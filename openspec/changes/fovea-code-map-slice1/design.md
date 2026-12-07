# Design: fovea code-map runner and opt-in work tool (Slice 1a)

## Components

1. **Sandboxed runner (`src/work/fovea.ts`)**:
   - Validates configured `binary` (must be an absolute path to an executable file; fails closed if absent or invalid; no PATH lookup or download).
   - Validates request arguments: `action` in `sketch | focus | impact`, `tokens` integer in `256..4000` (default `900`), `query` non-empty `<= 256` chars with no leading `-` or control chars (for `focus`), `base` matching strict git-rev syntax with no leading `-` or `..` (for `impact`).
   - Verifies `tmp` is not a symlink, builds env via `sanitizedEnv` (`TMPDIR = tmp`, `FOVEA_GIT_UNTRACKED_CACHE=0`, `GIT_OPTIONAL_LOCKS=0`, `FOVEA_MAX_FILES`, `NODE_OPTIONS=--max-old-space-size=<mb>`), builds argv via `sandboxCommand({ writableRoots: [tmp], denyReadRoots, allowNetwork: false }, argv, sandboxBinary)`, and runs under `spawnSession` with bounded `deadlineMs` and hard `captureChars` cap.
   - Frames stdout as untrusted navigation text (`[untrusted code-map output] ... [/untrusted code-map output]`), escaping any embedded closing marker.

2. **Opt-in work tool (`src/work/tools.ts`)**:
   - Adds optional `codeMap?: FoveaConfig` on `WorkToolsInput` (off by default). When omitted or `enabled !== true`, `definitions` and execution are unchanged.
   - When enabled, exposes `code_map` (`action`, `query?`, `base?`, `tokens?`), tracks active handles in `stopAll()`, and routes calls through `runFovea`.

## Open Decision (Before Slice 2)

Provisioning any third-party package (such as pinned `@monotykamary/fovea` and `@ast-grep/cli` with `--ignore-scripts`) into the work lane is a supply-chain decision that requires explicit council/owner approval before Slice 2 starts. Slice 1a adds no dependencies or lockfile changes.

## Rollback Plan

`codeMap` defaults to off and adds no database migrations, config migrations, or dependencies. Roll back by omitting `codeMap` (or setting `enabled: false`) or reverting the commit with `git revert`.
