# The `exec` codemode tool boundary

`exec` (rfcclub/anima#273) is one programmable tool: a short TypeScript script calls the session's own tools as typed
async functions (`tools.read`, `tools.edit`, `tools.bash`, …) and returns one structured result, so several calls cost
one model round instead of one per call. It is off by default; `ANIMA_WORK_EXEC=1` turns it on.

This document states what the runner enforces, and what it does not, so enabling it is a decision on evidence.

## What is enforced

| Guarantee | How | Where |
| --- | --- | --- |
| Nothing runs on a type error | the script is checked against the granted tools' signatures before the guest starts; the checked program is then transpiled, so the annotations and interfaces the checker accepted are erased and the guest receives plain JavaScript | `exec.ts` (`runExec`), `typecheck.ts` |
| Only granted tools exist | the guest gets one host function per granted tool and no other global; an ungranted name is a type error, and a runtime name check is the second belt | `exec-child.ts`, `exec.ts` |
| Every call is the direct call | each inner call dispatches through the same `executeWithOutcome` path a direct call takes (same agent, cwd, session, policy, refusals) | `tools.ts` (`execGrants`, `dispatch`) |
| Each call is recorded with its parent script | `onCall` fires before the guest sees the answer: one `exec-call` event per inner call (or one log line on the order lane) | `exec.ts`, `executor.ts`, `production.ts` |
| The guest is confined | psychoscript in a supervised child under the work sandbox: no ambient file, network, process, timer or `eval`. `console` is defined in the program's own space and the only text crosses to the host, so an odd argument is formatted, not refused | `exec-child.ts`, `supervisor.ts` (the `channel` protocol) |
| Hard deadline, partial output kept | the interpreter's own limit fires first with a grace window; the host kills the child at the deadline. Console output streams one line per call so it survives a hard kill, and the calls made so far travel back | `exec.ts`, `exec-child.ts` |
| An abandoned call is cancelled and recorded | each inner call has its own abort signal, linked to the session's; when the deadline or the child's exit wins the race the call is cancelled and recorded as `ok: false` before the run answers, so a retry does not apply it twice | `exec.ts` (`runExec`) |
| Bounds | script ≤ 20,000 chars, ≤ 50 inner calls, result ≤ 16,000 chars, logs ≤ 4,000 chars, output bytes capped in the interpreter | `exec.ts`, `exec-child.ts` |
| The channel cannot flood the host | a line over 1,000,000 chars is dropped whole with its head, never buffered | `line-stream.ts`, `supervisor.ts` |
| Fails closed when it cannot run | the tool is not offered on a Bun below 1.4, without the guest entry, or without the TypeScript compiler | `exec.ts` (`execRuntimeProblem`) |

## What is not enforced

- **Memory has no cap of its own.** Only the deadline ends a runaway allocation. This is pinned by the guest
  qualification suite (`__tests__/codemode/psychoscript-qualification.test.ts`).
- **A catastrophic regular expression is not interrupted.** The interpreter regains control and answers, but a
  pathological pattern still spends the wall limit; the deadline is what bounds it.
- **The type checker is advisory for what a script means, authoritative for what it can name.** It refuses an unknown
  tool or a wrong argument type before anything runs; it does not prove the script's logic.
- **Read reach is the direct tool's.** A nested `read` or `bash` reads what a direct call of the same tool may read;
  `exec` adds no path of its own. The sandbox, not `exec`, is the write and network boundary.

## Runtime and build

`exec` needs Bun 1.4 or newer (psychoscript's requirement) and the TypeScript compiler, which is a peer dependency
loaded only when the tool is first used. A deployed build must carry the guest entry beside `server.js`
(`bun build src/codemode/exec-child.ts --outfile …/dist/exec-child.js`); `scripts/deploy.sh` and `bun run build` do
this, and the server build keeps `typescript` external so an 8 MB compiler is not inlined into every server process.

## Measurement

`src/codemode/bench.ts` runs a fixed task set twice over the same fixture — one tool round per call, and one round
carrying a script — and reports model rounds, context characters, wall time and pass rate per arm, plus the paired
deltas. It uses a scripted planner and reports no token figure unless the planner gives one: the numbers are a
plumbing and shape measurement, never a model's behaviour.

### Measured

`bun src/codemode/bench.ts --runs 3`, scripted planner, on the repository's fixture set (this host, Bun 1.3.14,
psychoscript 0.16.1):

```
arm direct-tools: rounds 48, context 29415 chars, wall 175 ms, pass rate 100%
arm exec:         rounds 21, context  4092 chars, wall 9056 ms, pass rate 100%
```

The scripted planner decides both arms, so these are the shape of the saving, not a model's behaviour: the tool
rounds and the context a script's derived answer avoids are real, the per-call wall time of the interpreter is real,
and a token figure is absent because a scripted planner reports no usage. A model run would report tokens.
