# Design: Plugin manifest validation and startup loader (Slice 1a)

## Components

1. **Pure manifest parser (`src/plugins/manifest.ts`)**:
   - Zero host imports and zero filesystem/process side effects.
   - Defines `PLUGIN_CAPABILITIES = ["workTreeRead", "workTreeWrite", "tmpWrite"] as const` (`PluginCapability`). Network access is neither grantable nor representable in the type.
   - Enforces `MAX_MANIFEST_BYTES = 16 * 1024` before `JSON.parse`.
   - Enforces strict allowed keys at every object level: manifest (`id`, `version`, `entrypoint`, `tools`, `capabilities`), tool (`name`, `description`, `parameters`), parameter schema (`type`, `properties`, `required`), and each property schema (`type`, `description`).
   - Validates strict ID (`/^[a-z0-9][a-z0-9._-]{0,63}$/`, no `..`, must match the enabled directory name), version, relative entrypoint (no leading separator, control chars, or `..` segments), unique tool names (`/^[a-z][a-z0-9_]{0,63}$/`), bounded counts/lengths, and unique valid capabilities.

2. **Non-executing startup loader (`src/plugins/loader.ts`)**:
   - Exports `DEFAULT_RESERVED_TOOLS` (`bash`, `read`, `write`, `edit`, `publish`, `code_map`) and `loadEnabledPlugins(opts)`.
   - Keeps open owner questions from `#415` (where plugins live on disk and who may enable them) strictly as caller parameters (`pluginsDir`, `enabled`, `grantedCapabilities`, `reservedTools`, `log`).
   - When `enabled` is empty, returns `{ loaded: [], skipped: [] }` immediately as a no-op.
   - Resolves `pluginsDir` via `realpathSync`, validates each enabled ID before touching disk, verifies `realpathSync(pluginDir) === join(realpathSync(pluginsDir), id)`, opens `manifest.json` with `O_RDONLY | O_NOFOLLOW` (rejecting symlinks atomically), validates `isFile()`, `nlink === 1`, and `size <= MAX_MANIFEST_BYTES` via `fstatSync(fd)`, reads at most `MAX_MANIFEST_BYTES + 1` bytes from the open fd, parses via `parsePluginManifest`, checks capability grant subset (`grantedCapabilities`), resolves `realpathSync(join(resolvedPluginDir, manifest.entrypoint))` strictly inside `resolvedPluginDir` with regular-file, `nlink === 1`, and `X_OK` checks, and rejects tool collisions against the union of `DEFAULT_RESERVED_TOOLS`, caller `reservedTools`, and previously loaded plugins.
   - Returns immutable canonical `resolvedPluginDir` and `resolvedEntrypoint` on each `LoadedPlugin` so Slice 1b receives the resolved path directly. Note that `nlink === 1` on `manifest.json` and `entrypoint` is a point-in-time startup check, and the pinned `resolvedEntrypoint` can still change content between load time and Slice 1b execution; Slice 1b's verify-before-exec (open by fd and compare `dev`/`ino`/`mtime`, or re-resolve and compare) covers the rest. Because the plugin directory is operator-controlled, these startup-time checks are acceptable for Slice 1a.
   - Executes nothing in Slice 1a. Every skip log carries only `{ pluginId, reason, detail? }` with static reason codes and safe tokens (no absolute paths and no raw manifest contents), and exceptions thrown by a caller-supplied `log` sink are caught and swallowed so one bad sink cannot abort loading.

## Comparison with Closed PR #572 (`895f13bf`)

- **Kept from `#572`**:
  - Pure manifest parser (`src/plugins/manifest.ts`) with zero host imports or side effects.
  - Separate loader (`src/plugins/loader.ts`) enforcing operator-allowlisted loading, canonical path containment, deny-by-default capability grant subset checks, built-in and cross-plugin tool collision rejection, and canonical resolved entrypoint pinning for the runner.
  - Preserving the 5-file Slice 1 ceiling and noting that read-only work-tree enforcement in the existing sandbox must be qualified before Slice 1b grants `workTreeRead` without `workTreeWrite`.
- **Changed vs `#572`**:
  - `#572` split Slice 1 into six tiny ~40-line sequential PRs (`S1`..`S6`); Slice 1a consolidates `S1`+`S2`+`S3` (manifest validation, canonical containment, and admission checks) into one cohesive slice while keeping `src/work/*` untouched.
  - Makes `network` unrepresentable at the TypeScript type level and keeps storage root and enablement list as caller parameters instead of binding a default state path.
  - Adds an explicit 16 KiB manifest byte cap checked before parsing, unknown-key rejection at every schema object level, symlink-manifest rejection, and strict log sanitization (no absolute paths or raw manifest payloads).

## Slice 1 Budget and Criteria Accounting

- **Production budget**: `#415` caps Slice 1 at **5 production files / ~300 lines**. Slice 1a uses **2 production files** (`src/plugins/manifest.ts` at 95 lines and `src/plugins/loader.ts` at 119 lines; 214 production lines total), leaving Slice 1b up to **3 production files** and **~86 lines** for the sandboxed plugin runner, `src/work/tools.ts` / `executor.ts` wiring, and test plugin.
- **Success criteria status**: Slice 1a satisfies **SC-3** (ungranted or invalid plugin is skipped with a logged reason while startup succeeds) and the **empty-enabled no-op part of SC-1**. **SC-2** (sandboxed execution of a valid plugin tool), **SC-4** (runtime sandbox denial of undeclared writes/network/host state), and work-loop wiring for SC-1 are explicitly deferred to Slice 1b.

## Rollback Plan

Slice 1a adds two standalone, unwired modules under `src/plugins/` with zero edits to `src/work/*`, no dependencies, and no config or database migrations. Roll back cleanly by reverting the commit with `git revert`.
