# Plan: Plugin manifest validation and startup loader (Slice 1a)

- [x] Author Standard Orca spec and pass `orca gate-plan`.
- [x] Add real-filesystem RED tests in `__tests__/plugins/loader.test.ts` covering AC-1..AC-4 and run `orca record-red`.
- [x] Implement `src/plugins/manifest.ts` and `src/plugins/loader.ts` with zero edits to `src/work/*`.
- [x] Run focused tests, `bun run typecheck`, 3 security mutation proofs (grant subset, containment, collision), `orca verify`, `orca gate-code`, and hygiene checks.

## Acceptance criteria mapping
- SC-1 (partial, empty no-op and valid non-executing load): `__tests__/plugins/loader.test.ts` -> `[AC-1] returns no-op on empty enabled list and loads valid plugin with canonical paths without executing it`
- SC-3 (strict manifest rejection and sanitized skip logs): `__tests__/plugins/loader.test.ts` -> `[AC-2] rejects oversized, symlink, malformed, unknown-key, bad-id, bad-tool, and network-capability manifests without leaking paths or raw content`
- SC-3 (capability grant subset and path/symlink containment): `__tests__/plugins/loader.test.ts` -> `[AC-3] skips ungranted capabilities, escaped entrypoints or plugin dirs, and non-executable entrypoints while valid siblings still load`
- SC-3 (reserved built-in and duplicate tool collisions): `__tests__/plugins/loader.test.ts` -> `[AC-4] skips plugins with reserved built-in or duplicate tool names while keeping valid plugins loaded`
