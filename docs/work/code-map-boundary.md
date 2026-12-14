# The code-map process boundary

`fovea` (npm `@monotykamary/fovea`, MIT) is a standalone, pinned CLI. ANIMA never installs it, never downloads it and
never searches a `PATH` for it: `runFovea` (`src/work/fovea.ts`) runs exactly the absolute path an operator puts in
`work.codeMap.binary`, and refuses anything else before a child process exists.

This document states what the runner enforces on this host, and what it cannot enforce, so provisioning the binary is
a decision made on evidence rather than assumption. It is the qualification record the *agent code map* plan asks
for (`S1 – Qualify a confined code-map process boundary`), not a proof of correctness for `fovea` itself.

## What is enforced

Every `code_map` call is a supervised child under the existing work sandbox (`src/work/sandbox.ts`,
`sandboxCommand`):

| Guarantee | How | Where |
| --- | --- | --- |
| Writes are confined to the work `tmp` | `writableRoots: [tmp]` and nothing else; the work tree is read-only to the child | `fovea.ts` (sandbox profile) |
| No network | `allowNetwork: false`, i.e. `(deny network*)` in the seatbelt profile | `sandbox.ts`, `buildProfile` |
| Scratch files land in the work `tmp` | `TMPDIR` is set to the work `tmp` by `sanitizedEnv`; the host `TMPDIR` never reaches the child | `sandbox.ts`, `sanitizedEnv` |
| Wall time is bounded | deadline timer; on expiry the whole process group gets `SIGTERM`, then `SIGKILL` after a grace period | `fovea.ts`, `runFovea` |
| Stops are proven, not assumed | `stopAndProve` must report `proven`; an unproven stop returns an explicit "could not confirm the process stopped" error and keeps the handle supervised | `supervisor.ts`, `fovea.ts` |
| Descendants do not outlive the call | the same proven stop runs after a normal exit, not only on timeout | `fovea.ts`, `runFovea` |
| Memory is bounded | process-group RSS is sampled through `ps -axo pgid=,rss=` and the group is stopped above `maxMemoryMb`; a sample that cannot be taken fails closed | `fovea.ts`, `sampleProcessGroupRssKb` |
| Output is bounded | output is captured to at most `min(maxOutputChars, tokens * 6)` characters | `fovea.ts`, `runFovea` |
| Arguments cannot become options | `action` is one of three words; `query` may not start with `-` or contain control characters; `base` must match a strict rev pattern; `tokens` is an integer in `256..4000` | `fovea.ts`, `buildCliArgv` |
| Output is untrusted text | both success and non-zero-exit output is framed with `[untrusted code-map output: ...]`, and any embedded closing marker is escaped | `fovea.ts`, `frameUntrusted` |
| Ignored paths never reach the tool | `sketch`/`focus` run against a symlink-mirror view built under `tmp` with the ignore profile applied; the view is removed afterwards | `fovea.ts`, `createIgnoreMirror` |

`NODE_OPTIONS=--max-old-space-size=<mb>` and `FOVEA_MAX_FILES=<n>` are passed as extra hints. They are advisory: a
binary that ignores them is still bounded by the enforced rows above, and nothing in the report claims otherwise.

## What is not enforced

- **Sampled memory, not a hard cap.** RSS is sampled every ~100 ms (clamped 25–500 ms). A sharp allocation burst
  between two samples can transiently overshoot `maxMemoryMb` before the group is stopped. A hard cap would need a
  cgroup or an `rlimit` the host enforces; the sampled limit is what this runner guarantees today.
- **Read confinement is the work tree.** The sandbox profile denies writes outside `tmp` and denies network, but it
  does not restrict reads to the tree except for the configured `denyReadRoots`. A `fovea` build that reads arbitrary
  host files can therefore read them; the result is framed as untrusted text, which bounds what it can *do*, not
  what it can *read*.
- **`impact` runs against the real worktree.** Only `sketch` and `focus` use the ignore-mirror view, because
  `impact` needs the repository's actual git state. It reads the tree read-only and writes nothing.
- **`fovea` itself is not audited here.** This document covers the boundary ANIMA puts around the process. The
  binary's own behaviour, and its prebuilt parser dependency, are the supply-chain decision that stays with the
  operator: pin the version, install with `--ignore-scripts`, and record the digest.
- **One result list is written to the system temporary directory.** The CLI does this on its own; the sandbox denies
  a write outside the work `tmp`, so the call fails rather than escaping. That failure is reported as an error, not
  as an empty map.

## Qualifying a host

A host qualifies for `code_map` when `probeSandbox()` (`src/work/sandbox.ts`) passes: a write inside the work root
succeeds, and a write outside it and a write through a symlink both fail. That probe is also what gates the
end-to-end case of `__tests__/work/code-map-eval.test.ts`, so on a host where isolation is unavailable the
measurement is reported as skipped with the probe's own reason instead of a green tick.
