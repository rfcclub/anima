# Design: the `exec` codemode tool

## Shape

One tool, `exec`, takes `{ script }`: a short TypeScript program. The host type-checks it against the
signatures of the tools this session grants, then runs it on psychoscript in a supervised child. The script calls
the host's own tools as typed async functions (`tools.read`, `tools.edit`, `tools.bash`, ...) and returns one
structured value. Bash is not a codemode language: it stays a normal tool the script can call (`tools.bash`).

## Components

1. **Type check (`src/codemode/typecheck.ts`)**. The script is wrapped as the body of one async function and checked
   with the TypeScript compiler against declarations generated from the granted tools (one property per tool, its
   argument object and its return type). A type error is reported before the guest starts, so nothing runs. The
   checked program is then transpiled, so the annotations, interfaces and enums the checker accepted are erased and
   the guest receives plain JavaScript.
   `typescript` is a peer dependency loaded on first use, kept external to the bundle: a build without it reports the
   tool unavailable rather than running unchecked code.

2. **Runner (`src/codemode/exec.ts`)**. `runExec` validates the script bounds, checks the types, then starts the
   guest through `spawnSession` under the work sandbox. It serves each `call` request by running the granted tool
   through the same `executeWithOutcome` path a direct call takes (same agent, cwd, session, policy and refusals),
   appends a record to the returned trace, calls `onCall` so the caller records it with its parent script, and writes
   the answer back. Bounds: script length, inner calls, result characters, console characters, and a wall deadline.

3. **Guest (`src/codemode/exec-child.ts`)**. One psychoscript runtime per script. The only globals are `tools` (one
   async host function per granted tool) and `console`. Console output streams one line to the host as it is made, so
   it survives an outright kill; the interpreter's own deadline fires first with a grace window, so a timed-out run
   still reports its console output and the calls it made, and the host kills the child past the deadline.

4. **Channel (`src/utils/line-stream.ts`, `src/work/supervisor.ts`)**. Host and guest speak one JSON value per line
   over the child's standard streams: no socket, and both ends bound a line so a peer cannot make the other buffer
   without limit. `spawnSession({ channel: true })` opens the conversation.

5. **Wiring (`src/work/tools.ts`, `src/work/executor.ts`, `src/work/production.ts`)**. `exec` is appended to the
   offered tools only when `ANIMA_WORK_EXEC` turns it on and this runtime can host it (Bun 1.4, the guest entry, the
   compiler). The grants are the four work tools, each dispatching through `executeWithOutcome`. Each nested call is
   recorded (`exec-call` event in the work store; a log line in an order session).

6. **Measurement (`src/codemode/bench.ts`)**. A fixed task set runs direct-tools and exec arms with a shared planner,
   fixture and tools, and reports rounds, tool-result context characters, wall time, pass rate and (only when the
   planner reports it) tokens, plus paired per-task deltas. `bun src/codemode/bench.ts` prints it.

## Guarantees

- **Nothing runs on a type error**: the check precedes the guest, and a wrong argument type or an ungranted/ambient
  name (file, network, process) is a type error.
- **Every call is the direct call**: the guest reaches only the granted functions, and the host runs each through
  the same path a direct call takes.
- **Fail closed**: no ambient file, network, process, timer or `eval` access; a call that never answers cannot
  outlive the deadline.
- **The results are structured**: the model reads `{ ok, result, logs, calls, stopped?, error? }`, not prose.

## Rollback plan

No schema or config migration. Unset `ANIMA_WORK_EXEC` and the tool list is exactly as before; reverting the commit
removes it entirely.
