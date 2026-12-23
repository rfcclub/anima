# Implementation Plan: Continuity capabilities
### Task 1: Preserve configured tenant order, platform precedence and direct recall selection. Reject unknown tenant keys and preserve generic room routing. (SC-1, SC-2, SC-3)
- Create: packages/identity-runtime/src/continuity-profiles.ts
- Test: packages/identity-runtime/tests/continuity-profiles.test.ts
- [x] RED: assert configured platform selection, legacy fallback and unknown tenant rejection.
- [x] GREEN: read and validate the roster continuityProfiles section, use explicit capability matching for src/server.ts factories and configure the watched and static compositions. Reuse keys in default-tenants.ts and main.ts.
- [x] Run bun test packages/identity-runtime/tests and bun run build.
- [x] RED/GREEN: configured tenant selection and rejection of missing or conflicting roster profiles.
