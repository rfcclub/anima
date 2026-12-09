# Intent: anima-plugin-seam-slice1a

Source issue: `rfcclub/anima#415` (Slice 1a; approved intent, label `orca:approved`).

## Problem

Adding external plugin tools directly to the work loop without a strict manifest boundary and startup admission loader risks arbitrary host-side execution, path or symlink escapes, silent capability escalation, and built-in tool shadowing.

## Desired Outcome

Deliver Slice 1a of the plugin seam: a pure, host-independent manifest parser (`src/plugins/manifest.ts`) and a non-executing startup loader (`src/plugins/loader.ts`) that resolves caller-specified enabled plugins, enforces explicit capability grant subsets, pins canonical entrypoint paths inside each plugin directory, rejects tool name collisions, and logs sanitized skip reasons without crashing startup.

## Non-Goals

- Executing plugin subprocesses or wiring plugins into `src/work/tools.ts` or `src/work/executor.ts` (deferred to Slice 1b).
- Deciding on-disk plugin storage location or enablement authority policy (kept as caller parameters in Slice 1a).
- Granting network access to plugins (`network` is unrepresentable in the capability type).
- Remote plugin registries, auto-discovery, or dynamic installation.

## Constraints

- Zero edits to `src/work/*` in Slice 1a.
- Total Slice 1 production budget in `#415` is 5 files / ~300 lines; Slice 1a stays within 2 production files / ~170 lines.
- Manifest parser has zero host imports and performs no filesystem or process I/O.
- Loader executes nothing in Slice 1a and emits skip logs with no absolute paths and no raw manifest contents.
- Slice 1a satisfies SC-3 (ungranted or invalid plugin skipped with logged reason while startup succeeds) and the empty-enabled no-op half of SC-1; SC-2, SC-4, and work-loop wiring belong to Slice 1b.

## Success Criteria

- WHEN `loadEnabledPlugins` is called with an empty `enabled` list THEN it returns no loaded plugins and no skips without touching disk; when called with a valid enabled plugin THEN it returns its validated manifest and canonical `resolvedPluginDir` and `resolvedEntrypoint` without executing the entrypoint.
- WHEN a plugin manifest exceeds 16 KiB, is a symlink, contains malformed JSON, unknown keys, mismatched or invalid IDs, invalid tool definitions, or unknown/network capabilities THEN the plugin is skipped with a sanitized reason code and no path or raw manifest leakage.
- WHEN an enabled plugin requests a valid capability not in `grantedCapabilities`, escapes `pluginsDir` or its own plugin directory via traversal or symlink, or points to a non-executable entrypoint THEN it is skipped with a sanitized reason while valid sibling plugins still load.
- WHEN an enabled plugin declares a tool colliding with reserved built-in tool names or an already-registered tool THEN it is skipped with a collision reason while earlier valid plugins remain loaded.

## Intent Approval

Status: APPROVED
Approved by: owner (rfcclub/anima#415, label orca:approved)
Date: 2026-12-07
