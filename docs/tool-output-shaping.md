# Tool-output shaping (shadow experiment, #1090)

Status: **shadow only, opt-in**. Model input is never changed. No inference measurements exist yet.

## Insertion point

`runLoopMode` in `src/agents/loop.ts`, after an ordinary tool result is final and before it is added to the next
message. The optional `shadowToolOutput` run option receives `{ toolName, text, signal }`. It is not awaited and its
errors are swallowed, so it cannot alter the text the model gets. Identity, substrate, memory, permissions and
approval state are not touched.

## Code (`src/tools/output-shaping/`)

| File | Job |
| --- | --- |
| `spotlight-wire.ts` | `POST /v1/spotlight` contract: plain JSON or zstd (decoded size capped at 8 MiB), score validation. |
| `scorer.ts` | `ToolOutputScorer` interface and the rule-only `lexicalScorer` baseline. |
| `spotlight-client.ts` | Scorer for a Spotlight-compatible endpoint. Loopback `http` only, no cloud fallback, no redirects. |
| `shape.ts` | Line selection to a character budget, with safe fallback. |
| `shadow.ts` | `observeToolOutput`: shapes, reports counts only, never returns changed text. |

## Rules the shaper keeps

- Always kept: failure lines, exit status, source locations (`file:line`, numbered grep lines), and the enclosing
  declaration of any selected indented line. Omitted ranges are marked `[... lines a-b omitted ...]`.
- Protected lines may exceed the budget. The report shows `protectedLines` and `shapedChars`.
- Falls back to the original text, with a reason in the report, on: oversized input (over 20,000 lines or 2 MiB),
  scorer error, timeout, abort, or scores that are missing, non-finite, outside [0,1] or the wrong count.
- Tool text is only split and scored. It is never read as an instruction. Reports hold counts, never output.
- The original output stays with the caller. Shadow mode drops nothing, so there is no retrieval path to guard yet.
  Live shaping must keep original output behind the same access check as the tool that produced it.

## Adapter

- Model aliases are whatever the local endpoint maps. ANIMA sends the configured string as `model`.
- `thinking` is passed through unchanged when set and omitted otherwise. The endpoint decides what it means.
- Auth is a bearer secret made for the local endpoint only (`localSecret`). Provider credentials are never sent.
- Scores compare only inside one request. Signed diagnostic deltas map to (0,1) with `boundedScore`.

## Still to do (not done here)

1. Frozen fixtures: 1k/5k/10k lines, critical spans at start, middle and end, near-duplicates, late corrections,
   grep, source, repeated lines, conflicting output.
2. Arms at equal budget: unchanged, lexical, Qwen3-Reranker-0.6B batched. Later: SWE-Pruner, ICR, CoRe-R heads.
3. Report critical-span recall, downstream tokens including rereads, p50/p95 latency, peak memory, paired task
   outcomes, by tool type.

## Go / no-go

**No-go for live shaping today.** Nothing has been measured. Keep shadow mode. If rules tie the reranker on
quality and cost less, keep rules.
