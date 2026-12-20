# Plan: the `exec` codemode tool

- [x] `src/codemode/typecheck.ts`: type-check the script against grants, before any side effect.
- [x] `src/codemode/exec.ts`, `src/codemode/exec-child.ts`: run the checked script on psychoscript in a supervised
      child, serve each call through the direct tool path, bound deadline/calls/result, keep partial output.
- [x] `src/utils/line-stream.ts`, `src/work/supervisor.ts`: the bounded newline channel between host and guest.
- [x] Wire `exec` into the work tools and both work lanes (`ANIMA_WORK_EXEC`, runtime gate, nested-call audit).
- [x] `src/codemode/bench.ts`: the fixed task set and the direct/exec comparison.
- [x] Tests: `__tests__/codemode/exec-tool.test.ts`, `__tests__/codemode/exec-work-tools.test.ts`,
      `__tests__/utils/line-stream.test.ts`.
- [x] Deploy: build the guest entry beside `server.js` and keep `typescript` external.

## Acceptance criteria mapping
- SC-1 (several calls gated, logged, one structured result): `exec-tool.test.ts` `[AC-2]`; `exec-work-tools.test.ts` `[AC-2]`.
- SC-2 (deadline stops it, output so far returned): `exec-tool.test.ts` `[AC-6]`.
- SC-3 (no filesystem/network/process outside grants): `exec-tool.test.ts` `[AC-4]`; the qualification suite pins the guest.
- SC-4 (type error before any tool runs): `exec-tool.test.ts` `[AC-3]`; `exec-work-tools.test.ts` `[AC-4]`.
- SC-5 (fixed set measured with and without): `src/codemode/bench.ts`.
