# ADR-0003: Pi as the harness runtime candidate, qualified at 1.1.x

**Status:** Proposed (recommendation only; no qualification run is recorded yet — the Mac Mini run and then a
Windows run must pass through the judge below before this can move to Accepted)

## Context

ANIMA drives an agent–harness pair: ANIMA owns identity, memory and tools, the harness owns the model loop,
the session, Code Mode and the tool policy inside the harness. The harness therefore has to be drivable
programmatically, keep one session across revisions, run Code Mode with state, reach a strong-model provider
through a custom provider config, and run on Windows as well as the Mac Mini.

The comparison of 2026-10-11 looked at Pi, Crush and Prime Agent:

| | Pi | Crush | Prime Agent |
|---|---|---|---|
| Language | TypeScript (Node ≥ 22.19) | Go, single binary | Rust + Python runtime |
| Programmatic control | `--mode rpc` (JSONL), `--session-id`, SDK | `crush run --session`, HTTP `/v1` | `--mode rpc/acp/daemon` |
| Code Mode | built-in `codemode` tool with `store`/`load` | none, MCP only | persistent IPython REPL |
| Tool policy | `--tools` / `--exclude-tools`, extensions | permissions allow-list | `--tools`, "not a security sandbox" |
| Windows | installer, CI matrix includes windows-x64/arm64 | first-class | beta channel only |

## Decision

**Recommendation, not yet a decision: Pi, qualified at 1.1.x in an isolated profile.** **Crush** is the named
fallback: it is the strongest on Windows and has an HTTP API. **Prime Agent** is left for later evaluation —
pre-1.0, beta-only Windows builds, and it runs model-written Python with user permissions.

This ADR stays **Proposed** until the evidence exists:

- **Provisional Mac result:** a Mac Mini run that passes the judge below is a *provisional* result. On its own it
  does not make Pi the harness runtime, because the issue requires the same checks on Windows.
- **Completed cross-platform decision:** the Mac Mini run passes **and** a Windows run either passes or records
  every failure with its raw output and exit code. Only then does this ADR move to Accepted.
- **No run recorded yet.** The judging half is versioned here; the runner that produces real evidence (isolated
  Pi 1.1.x install, disposable repository, the owner's custom provider config) has not been run in this
  repository's CI, and the CLI accepting a hand-written or empty Windows section does not prove Windows. Without
  Windows evidence a Pi decision stays provisional, and the reasons say so (`windows: not run, the Pi decision
  stays provisional`).

### What the judge accepts as evidence

`scripts/harness-qualification.ts` judges recorded evidence, not a summary. A step's exit code and output are
necessary but **not sufficient**: a process that exits 0 with generic progress chatter proves nothing. Each
required step must also carry a typed `observation` of the facts that prove the named operation, and the judge
fails a step whose facts are missing or mismatched:

| step | required observation |
| --- | --- |
| `launch` | `rpcMode: true` |
| `prompt` | `responseChars > 0` |
| `settled-report` | `settled: true` |
| `revision-1` / `revision-2` | `revisionCount: 1` / `revisionCount: 2` (same session) |
| `cancellation` | `cancelled: true`, `exitProved: true` (the process was seen gone) |
| `resume` | `resumed: true` |
| `codemode-store` | non-empty `storedValue` |
| `codemode-load` / `codemode-load-after-resume` | `loadedValue` equal to the stored value |
| `tool-denial` | `denied: true`, `deniedBy: "harness"` (ANIMA's tool layer does not count) |
| `strong-model` | `responseChars > 0`, plus `model` and `provider` (the custom provider) |
| `extension-compat` | a non-empty `extensions` list, each with `name`, `version`, `compatible` |

A step additionally passes only with a recorded exit code (`cancellation` may exit non-zero, since a cancelled
run does), non-empty raw output, and no credential in that output (the report redacts, and a credential fails the
step). The lifecycle steps must all name the same session ID.

Isolation is checked on **canonical absolute paths** as resolved on the machine that ran qualification, not on
spellings: the install prefix and profile are canonicalised (aliases and `..` segments resolved) and compared against
the global install and settings path, which must be separate. Containment is decided segment by segment on
normalised absolute paths, never with `path.relative`, which is drive-sensitive: a different drive or UNC share is
`separate`, and otherwise the roots and every whole segment must match. The Windows comparison folds case, strips
`\\?\`/`\\?\UNC\` extended-length prefixes and trailing dots and spaces per segment, so those spellings of a path
inside the global install are refused, while `.pi-local` stays a sibling of `.pi`. Nesting
is refused in **both** directions: the isolated profile must not be inside the global install, and the global
install must not be inside the isolated profile. A
before/after digest of the global install is a separate check. The judge takes an injectable platform/canonical
seam so Windows semantics can be tested on another host; that is a test seam, not proof of a Windows run.

`decideHarness` returns Pi only when every Mac Mini run qualifies and no Windows failure is unrecorded. A
Windows check that failed with a non-zero exit and its output kept is a recorded failure, as the issue's Windows
criterion says, not a blocker. A judged problem at exit 0 (a credential in the output, a session mismatch, a
missing or mismatched observation) is still blocking on either platform: keeping the output does not excuse it.

The runner writes its record as `{ "runs": [ ... ] }` and the same script judges it, so the decision is taken
from the evidence file and not from a retyped summary:

```sh
bun scripts/harness-qualification.ts evidence.json   # 0 pi, 1 not-pi, 2 unreadable evidence
```

Evidence that is not JSON, that has no `runs` array, or that carries a run or step the judge cannot read (unknown
or duplicate step id, missing `output`, an `exitCode` that is not a number or `null`, malformed `observation`) is
refused with exit 2 — never judged as a pass, never allowed to crash the judge.

## Consequences

- **Positive:** the harness choice is a judged artefact, not a preference; a pass cannot be claimed from a
  summary or from exit 0, and a platform-specific failure has to name its output and its typed facts.
- **Negative:** the runner that collects the evidence lives outside the repository (it uses the owner's
  provider config and a disposable repository), so only the judging half is versioned here. Nothing in this
  repository can produce real Mac Mini or Windows evidence on its own.
- **Open:** whether the harness uses Fabric's `fabric_exec` or Pi's native `codemode`; where the kourier and
  opendesign provider configs live; whether pi-soffio's identity integration is loaded into the harness profile.
