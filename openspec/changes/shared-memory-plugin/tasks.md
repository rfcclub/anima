# Implementation Plan: Shared plugin
### Task 1: Preserve configured database overrides and default session routing. Reject missing stores without using another session. (SC-1, SC-2)
- Test: packages/openclaw-adapter-shared/test/session-routing.test.ts
- [x] RED: assert explicit session precedence, configured default, database override and absent state.
- [x] GREEN: introduce session-routing.ts, change index.ts to use separate store and state callbacks, configure memory-store.ts.
- [x] Run bun test and the plugin build.
