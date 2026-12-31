# Spike: what context management in ANIMA should add (#766)

Commit surveyed: `91fbb7ac`. Every `file:line` below is at that commit. Token figures are the code's own estimate
(`estimateTokens`, characters / 4, `src/utils/tokens.ts:6`), not provider counts. All measurements use synthetic text
produced by `scripts/spikes/context-measure.ts`; no private session was read. The spike changes no production code.

## Answer

The live context path is mostly enough. Four findings need a decision, and none needs new machinery:

1. **The DAG context engine is write-only.** Talk turns are stored in it, but nothing it holds reaches a prompt, and
   nothing compacts it. Retire it or wire it; do not leave it half-on. (Recommendation R1.)
2. **Channel threads use a keyword summary that loses plain decisions.** (R2.)
3. **`docs/COMPACTION_STRATEGY.md` describes the DAG engine as the live compactor. It is not.** (R3, fixed in this change.)
4. **Per-turn section sizes are not kept over time**, so growth cannot be read from a real session today. (R4, belongs to #623.)

Everything else (talk compaction, work loop, tool results, retrieval caps, sub-agents) is "do nothing" for now.

## 1. What each runtime path does

| Path | Prompt holds | Compacted by | Reset by |
| --- | --- | --- | --- |
| Town talk (`src/ui/features/town/api/talk.ts`) | system prompt, skills, substrate blocks (2,000), recalled memory (2,048), stored summary, history up to T | model summary of everything before the newest 10 messages, when size or idle fires | `/new`, rotation, idle reset |
| CLI talk (`src/cli.ts`) | system prompt, stored summary, all live turns | same summary, when 70% of `compactThreshold * 4` is crossed | rotation at 200 turns or 24 h |
| Channel (`src/server.ts:1307`, `src/memory/thread-store.ts`) | system prompt, thread of at most 50 messages, then the 30,000-token history trim | keyword extract of the oldest half, no model call | none |
| Work loop (`src/agents/loop.ts`, `src/work/`) | clean work prompt, every turn of this session, tool results | model summary at 70% of 200,000 | a new session per run, 5 iterations each |

### Town talk

- **Section sizes.** `assembleTurnPrompt` builds the system text (`src/agents/turn-prompt-assembler.ts:64`). Substrate
  blocks are capped at 2,000 tokens (`:234`). Recalled memory is capped at 2,048 (`src/agents/turn-memory-bootstrap.ts:111`).
  Each section is measured by `measure(...)` (`:110`) and saved with the history size (`src/agents/session.ts:628`).
- **History cap.** `assembleTurnMessages` (`:274`) trims prior history to `priorHistoryTokenBudget`, default 30,000
  (`:27`). The newest exchange is always kept whole (`trimPriorHistory`, `:41`).
- **Trigger.** T is 50% of min(window, 256,000), so 128,000 by default (`src/session/talk-compaction.ts:16,25`). Both the
  size before the turn and the predicted size after it must pass T (`src/session/castle-compaction.ts:69,94`). Idle
  for 30 minutes also fires it (`:12`).
- **Bound when compaction is skipped.** The talk path passes T as the history budget (`talk.ts:188,257,426,987,1173`),
  so a prompt stays bounded even when compaction fails.
- **Summary.** One model call keeps decisions, open tasks and preferences, and merges with the previous summary
  (`castle-compaction.ts:194`). The newest 10 messages stay raw (`:13`). A failed run is not retried for 30 minutes (`:23`).
- **Retrieval.** Memory is recalled per turn from the user message, `topK` default 5 (`turn-memory-bootstrap.ts:139`).
  The model can also search stored context with `anima_context_search`.
- **Resets.** Rotation at 200 turns or 24 h (`src/session/rotate-talk-session.ts:11,14`), idle reset after consolidation
  (`src/session/reset-after-dream.ts`, #669).

### CLI talk

- History is not trimmed. `buildSessionMessagesFromTurns` sends every live turn (`src/cli.ts:487`,
  `src/agents/messages.ts:32`).
- Compaction runs only after a reply that carries usage data (`cli.ts:576`). `SessionManager` flags it at 70% of
  `compactThreshold * 4` (`cli.ts:342`, `src/session/manager.ts:13,189`), which is 168,000 tokens at the default 60,000.
- In practice rotation wins: 200 turns of about 560 tokens is about 112,000.

### Channel

- Thread cap is 50 messages (`thread-store.ts:15`). Past it, the oldest half is replaced by one summary row (`:98`).
- The summary is extractive. Per message it keeps the question lines, else the lines that match
  `→|confirmed|agreed|OK|decided|approved`, else the first and last line (`:148`). It is cut at 3,000 characters.
- Tool use is kept as a one-line list, each result preview cut to 100 characters (`:16`).

### Work loop

- Each iteration resends the whole session: `buildSessionMessagesFromTurns(turns, ...)` (`loop.ts:433`). No history trim applies.
- One tool result is cut to 8,000 characters (`loop.ts:74`).
- A work session runs 5 iterations by default (`src/work/config.ts:89`). `runLoopMode` itself defaults to 10 (`loop.ts:228`).
- Compaction needs 70% of 200,000 (`src/work/production.ts:328`, `manager.ts:13`). With the prewalk executor it also
  compacts once when the walker hands over (`src/work/executor.ts:504`).

### Where documentation and code differ

| Document says | Code does |
| --- | --- |
| `COMPACTION_STRATEGY.md`: `checkCompaction()` calls `CompactionEngine.compact()` at 75% of budget | `checkCompaction` only returns a flag at 70% soft and 85% hard (`manager.ts:189`). `CompactionEngine` has no caller in `src/` |
| Same file: leaf and condensed DAG passes shrink the live context | Live compaction is one model summary (`castle-compaction.ts`). The DAG store is never compacted |
| `tool-output-shaping.md`: shadow only | Matches code. Model input is cut only by the 8,000-character cap |

## 2. Techniques in the reading, against what exists

| Technique | What ANIMA has | Cost and risk of adding more | Verdict |
| --- | --- | --- | --- |
| Compaction | Model summary on talk, work loop and CLI. Keyword extract on channels | A summary is a paid call, and its quality is untested (#630) | Enough. Channel is the weak spot (R2) |
| Structured notes | Memory store, substrate blocks, session summary, handoff at session end | Another note store would duplicate #1 | Nothing to add here |
| Just-in-time retrieval | Per-turn recall (cap 2,048), `anima_context_search`, skills loaded on demand | More retrieval raises prompt size every turn | Enough |
| Tool result clearing | 8,000-character cap per result. Shadow shaper only | Saves tokens only in long loops (below). Risk: a cleared result the model needs again | Not yet (below) |
| Sub-agents | Work sessions start clean each run. Mesh jobs run separate agents | Hand-off text is lossy | Enough |
| Windowing | 30,000-token trim, T on talk, 50 messages on channels | A hard window drops facts without a summary | Enough: T is also the history budget |

## 3. Measurements

Run with `bun scripts/spikes/context-measure.ts`. Fixed inputs are stated; history logic is the real code.

### M1. Talk path, 700 synthetic turns

Inputs: user 80 tokens, reply 600, fixed sections 11,548 (system 6,000, skills 1,500, substrate 2,000, memory 2,048),
summary 4,000. History size is measured with the real `assembleTurnMessages` and `decideCompaction`.

| Turn | History sent | Prompt total | Event |
| --- | --- | --- | --- |
| 1 | 80 | 11,628 | |
| 50 | 33,400 | 44,948 | |
| 100 | 67,400 | 78,948 | |
| 150 | 101,400 | 112,948 | |
| 173 | 7,499 | 19,047 | compaction, kept 10 messages |
| 334, 495, 656 | 7,499 | 19,047 | compaction |

Growth is linear at about 680 tokens a turn, then falls back to 19,047 after each compaction (one per 161 turns).
The history cap and the trigger agree, so no turn goes unsummarized between 30,000 and T.

### M2. Work loop, input tokens per run

Model, not a trace: system 9,000, goal 1,500, assistant 400, a tool result of 500 or 2,000 tokens (the 8,000-character cap).
"Clearing" replaces results older than the newest 3 iterations with a 40-token stub.

| Iterations | Result size | Last prompt | Cumulative input | With clearing | Saved |
| --- | --- | --- | --- | --- | --- |
| 5 (work default) | 2,000 | 20,100 | 76,500 | 74,540 | 3% |
| 10 (loop default) | 2,000 | 32,100 | 213,000 | 171,840 | 19% |
| 30 | 2,000 | 80,100 | 1,359,000 | 671,040 | 51% |
| 60 | 2,000 | 152,100 | 4,878,000 | 1,749,840 | 64% |
| 10 | 500 | 18,600 | 145,500 | 135,840 | 7% |

Compaction in the work loop needs about 59 iterations of capped results. At the 5-iteration default it never fires.

### M3. Channel thread, 400 synthetic messages

| Check | Result |
| --- | --- |
| Thread size after each compaction | 1,385 to 1,985 tokens |
| Summary rows | always 1 |
| A decision worded "Decision: ..." | lost after the first compaction |
| A decision worded "We agreed ..." | kept through every compaction |

The thread is cheap. What survives depends on whether a line matches the word list. One short run shows it; it is not a
quality benchmark.

### M4. DAG context engine, 300 synthetic messages

| Call | Result |
| --- | --- |
| Ingest as `session.ts:473` does | 300 messages stored, 0 summaries |
| Assemble with an object, as `turn-prompt-assembler.ts:91` does | 0 tokens, no text |
| Assemble with positional arguments, as the store's own signature | 300 messages, 90,000 tokens, still no `systemPromptAddition` |

Two causes. `BunContextEngineImpl.assemble` takes positional arguments (`src/memory/context-store.ts:235`) but is called with
one object, so it looks up the wrong conversation. And `ContextAssembler.assemble` never sets `systemPromptAddition`
(`packages/context-engine/src/dag/assembler.ts:76`), which is the only field the prompt code reads (`:96`).
`anima_context_describe` has the same call shape and always answers "(no context assembled yet)"
(`src/tools/executor.ts:1254`).

## 4. Recommendations

| # | Gap | Recommendation | Why |
| --- | --- | --- | --- |
| R1 | DAG engine stores every talk turn and returns nothing | Separate intent: retire the talk-path ingest and the `assemble` call, or decide to wire it. Retire is the smaller change | It duplicates castle compaction. It costs a write per turn and the log line "context assembled" reports 0 tokens |
| R2 | Channel summary drops plain decisions | Separate intent, needs an owner decision on cost: reuse the castle summarizer on channel compaction (one call per about 25 messages). Cheaper option: widen the word list | M3 shows loss. Frequency on real threads is unmeasured, so measure on redacted threads first |
| R3 | Doc describes a compactor that is not live | Done here: correction note in `COMPACTION_STRATEGY.md` | Code wins over documents |
| R4 | Only the latest turn's section sizes are stored | Pass to #623: keep one row per turn, or log the sections | `session-store.ts:704` overwrites per session, so growth in a real session cannot be read |
| R5 | Tool result clearing | Do nothing now. Revisit if `maxIterationsPerSession` rises above about 10 | M2: 3% at 5 iterations, 19% at 10, 51% at 30 |
| R6 | Talk trigger | Do nothing | History budget equals T, so no silent loss. Raising or lowering T is a cost choice for #623 data |
| R7 | CLI talk sends all turns | Do nothing | Rotation at 200 turns stops growth before the 168,000 flag |
| R8 | Notes, retrieval, sub-agents, windowing | Do nothing | Caps exist on each. New stores belong to #1 |

One thing to settle before R7 is read as safe: `session.compactThreshold` means a token threshold on Town (when set) and
a quarter of one on CLI talk (`cli.ts:342`). A reader of the config cannot tell which. A rename or one comment belongs
with R1's cleanup.

## 5. Limits of this spike

- Token counts are characters / 4. Real counts differ by model and language.
- M1 and M2 use fixed synthetic section sizes. They show the shape and where triggers fire, not a real agent's prompt.
- M2 is a model of the loop, not a trace of a real run.
- M3 shows that loss exists, not how often it happens.
- No summary quality was measured. #630 covers what summaries cost.

## 6. Follow-up intents (proposed, not started)

1. Retire the DAG context engine from the talk path (R1).
2. Channel summary: choose between the model summarizer and a wider word list, after a redacted-thread measurement (R2).
3. Keep per-turn section sizes for #623 (R4).
