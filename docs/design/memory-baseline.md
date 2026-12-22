# Baseline: how memory reaches an agent, and how to measure it

Work order: rfcclub/anima#408 (Phase A slice of #1). Status: proposal for review.
Inspected revision: `ad411243b72361fc65b3d73176cd37dfdead9047` (default branch, "order approved issues older than a week ahead of newer work (#1212)").

This document makes no claim that memory improves agent behavior. Nothing here was measured end to end. It maps the code, defines a protocol, and proposes small follow-ups.

Labels used throughout: **[INSPECTED]** read in source at the revision above. **[OBSERVED]** a command was run and its output seen. **[ASSUMED]** inferred, not confirmed. **[UNKNOWN]** not determined.

## 1. Observed evidence (the only observations in this slice)

- [OBSERVED] `bun test __tests__/memory/untrusted-boundary.test.ts __tests__/memory/hindsight-adapter.test.ts scripts/claude/recall-dedup.test.ts` -> 36 pass, 0 fail, 107 expect() calls.
- Everything else below is [INSPECTED] or stated otherwise. No live Hindsight service, no live memory database and no real agent session were used.

## 2. Map: memory to context

### 2.1 Stores and write paths

| Step | Entry point | Notes |
|---|---|---|
| Store contract | `src/memory/contract.ts` (`AgentMemoryStore`: `remember`, `recall`, `bootstrap`, `recent?`, `forget`, `findByTag?`, `rememberOnce?`) | 17 scopes (`MemoryScope`). |
| Agent tool write | `src/tools/executor.ts` cases `anima_remember`, `anima_forget`, `anima_recall`, `anima_bootstrap` | `remember` and `forget` go through `guardAgentWrites` (`src/memory/scoped-store.ts`). `recall` and `bootstrap` call the store directly, with no scope guard in the handler. |
| Write authorization | `src/memory/scoped-store.ts`: `LOCKED_SCOPES = identity, private, heartwood`; `ScopedMemoryStore`; `DEFAULT_WRITE_SCOPES` | Write side only. Cartridge `writeScopes` come from `src/agents/turn-memory-bootstrap.ts`. |
| Identity-runtime write | `src/identity-runtime/idempotent-remember.ts`; grants in `src/identity-runtime/projection-grant-store.ts` | Grants carry `write_scopes_json`. |
| Session-end summary | `src/session/cross-session-memory.ts` (summarize turns with `Compactor`, then `memoryStore.remember`, claim tokens, `"complete" \| "incomplete"`) | The only path that turns a conversation into a durable record without an agent tool call. |
| Hindsight retain | `src/memory/hindsight-retain.ts` (`retainConclusion`, banks `anima-<agent>` and `anima-colony`); `src/memory/hindsight-primary.ts` (idempotent retain with `document_id: memory:<id>`) | Opt-in by `memory.hindsightRetain` / `memory.hindsightPrimary` (`src/config/types.ts`). Documented in `docs/hindsight-agent-banks.md`. |
| Embedding egress | `src/memory/embedding-egress.ts`, `embedding-policy.ts` | Blocks locked or confidential records from the embedding provider. This is the only outbound check found; it covers embeddings only. |

### 2.2 Read and delivery paths

| Path | Entry point | What reaches the prompt |
|---|---|---|
| Per turn (runtime off) | `appendTurnMemory` in `src/agents/turn-memory-bootstrap.ts` | `adapter.recall(message, topK)` then `untrustedSection("[Memory Context]")`. On error: logs and continues with no memory. Falls back to `memoryStore.bootstrap(maxEntries 8)` only when the agent has `anima_*` tools and no memory section exists. |
| Per turn (runtime on) | `appendGenericRecall` in `src/identity-runtime/anima-projection-compiler.ts` | Same recall, same fence. A substrate view is added under a token budget (`substrateViewMaxTokens`), with `droppedScopes` reported. |
| Session open / wake | `SessionLifecycle` in `src/session/lifecycle.ts` | Session context files, extra action output, crossing, last 10 dream-beam summaries, then `adapter.recall(intent or "session open <agent>", topK 5)`. Each recall error is logged and skipped. |
| Hindsight leg | `withHindsight` in `src/memory/hybrid-adapter.ts` wraps `HindsightRecallAdapter` (`src/memory/hindsight-adapter.ts`) | Only if `memory.hindsightBank` is set. `local-first` by default, `extra-first` with `hindsightPrimary`. On config, HTTP, timeout or network failure it returns `[]` and logs; the turn gets no signal that recall was skipped. |
| Harness hook (Claude Code) | `runHook` in `scripts/claude/identity-client.ts` | Runtime recall + Hindsight + local fallback, relevance filter, then session dedup (`scripts/claude/recall-dedup.ts`, `docs/recall-session-dedup.md`). |
| Compaction | `src/session/compactor.ts`, `talk-compaction.ts`, `castle-compaction.ts`; `docs/COMPACTION_STRATEGY.md` | Shrinks live context. Per `docs/COMPACTION_STRATEGY.md`, it does not communicate with the persistent memory store. After compaction the dedup hook gets no reset signal (`docs/recall-session-dedup.md`). |
| Prompt fence | `src/memory/untrusted.ts` | Every replayed memory block is labelled untrusted data. |

### 2.3 Findings

1. [INSPECTED] **Delivery is gated by config.** Hindsight recall exists only when `memory.hindsightBank` is set; retain only when `hindsightRetain` or `hindsightPrimary` is set. An agent without these has no Hindsight wiring at all. A missing memory can therefore be absent wiring, not poor retrieval.
2. [INSPECTED] **Backend failure is silent to the agent.** Hindsight and the per-turn adapter return empty or log and continue (`turn-memory-bootstrap.ts`, `hindsight-adapter.ts`). Nothing records, per turn, whether recall returned empty because nothing matched or because the backend failed. Logs carry `outcome: ok|timeout|error` for Hindsight only.
3. [INSPECTED] **No per-turn delivery record.** No source found that stores which memory ids were placed into a given turn's prompt. Without it, "was the memory delivered" cannot be separated from "did the model use it". [UNKNOWN] whether another module records this; a search by recall/delivery names found none.
4. [INSPECTED] **Authorization is write-side.** Locked scopes guard writes and embeddings. Read-side filtering by scope on `anima_recall` and on the prompt paths was not found. Hindsight bank separation (`docs/hindsight-agent-banks.md`: agents never read `coding-agent::<repo>`) is a convention in bank names, not a check in the recall adapter, which takes any configured bank string. [ASSUMED] bank config is trusted.
5. [INSPECTED] **Outbound redaction is partial.** The harness hook has a term-list guard (`scripts/claude/sensitive-terms.ts`) before the relevance and dedup decision calls; its own doc states it misses personal material that matches no listed term. The ANIMA turn path has no equivalent before `adapter.recall` sends the user message as a query to Hindsight (`hindsight-adapter.ts` posts `query` as is).
6. [INSPECTED] **Deletion does not propagate.** `anima_forget` removes one local entry by id. `HindsightRecallAdapter` has no delete; `hindsight-primary.ts` retains with a deterministic `document_id` but no forget path was found. Hindsight consolidates retained text into derived observations ([ASSUMED] from `docs/hindsight-agent-banks.md`, which mentions per-bank observation consolidation); no mapping from a forgotten local id to those observations was found.
7. [INSPECTED] **Staleness has no first-class handling.** `RecallOptions` supports `recentDays`; there is no supersede or invalidate relation in `AgentMemoryStore`. A corrected fact is a new record next to the old one.
8. [INSPECTED] **Restart continuity depends on the session-end summary.** If the session ends `"incomplete"` the summary is not written and the session stays open (`cross-session-memory.ts`). A correction given in a conversation that never ends cleanly is only in the turn history.

### 2.4 Reconciliation with existing work

| Existing item | What it covers | Gap for this work order |
|---|---|---|
| `docs/recall-session-dedup.md` and `scripts/claude/recall-dedup*.ts` | Hides repeats within a host session, harness hook only | Reduces delivery on purpose. A delivery metric must count dedup suppression separately from retrieval misses. |
| `docs/hindsight-agent-banks.md`, `hindsight-retain.ts` | Retains conclusions to per-agent banks | Retain only; no read policy, no delete. |
| `src/memory/embedding-egress.ts` | Scope check before embedding provider | Does not cover Hindsight query or retain, or the model prompt. |
| `docs/COMPACTION_STRATEGY.md` | Context compaction vs persistent memory | States they are independent; the interaction (what a compaction drops that memory should have kept) is unmeasured. |
| `openspec/changes/dedicated-memory-compatibility` | Schema fix for migration and sync | Unrelated to delivery; no overlap. |
| `docs/design/attributed-claims.md` | Attributed claims design | [UNKNOWN] overlap with stale or corrected facts; not read in depth. Reviewer to confirm. |

## 3. Smallest executable follow-up: a delivery probe

The smallest useful step measures delivery only, with no model in the loop.

Proposed: one test file that builds a temporary store with generated synthetic records, calls the same functions the turn uses (`appendTurnMemory`, `SessionLifecycle` open, `runHook`), and asserts which record ids appear in the resulting system text. Hindsight is replaced by an injected `fetchFn` (the adapter already accepts one), so no network and no private data are involved.

Commands to run once it exists (the file does not exist yet):

```sh
bun test __tests__/memory/delivery-probe.test.ts
bun scripts/publish-guard.ts . --public --since origin/master
```

Blockers: none known for the store and prompt paths. [UNKNOWN] whether `SessionLifecycle` can be built in a test without a full agent loader; check before sizing.

## 4. Evaluation protocol

### 4.1 Principles

- All fixtures are generated from a seeded generator (seed recorded in the result). Facts are invented, for example `"project <word> uses port <number>"`. No real memory, logs, bank exports, identities or secrets enter the repo, an issue or a PR.
- Metrics, thresholds and sample sizes are fixed before any run. Thresholds below are proposals for review; changing them after seeing results voids the run.
- Each failure is labeled with one cause: **NO_WIRING** (the path was never configured or never called), **NOT_RETRIEVED** (path ran, record exists, not returned), **NOT_DELIVERED** (returned but dropped by budget, dedup or filter before the prompt), **NOT_USED** (in the prompt, model ignored it). Only a delivery probe can separate the first three; NOT_USED needs a model.
- A model's statement that it remembered something is not evidence. Verification uses host-observed evidence: the assembled prompt text captured at the call site, the stored record, the backend request log, and the tool-call record from the host. An outcome counts as verified only when one of these shows it.

### 4.2 Conditions

| Condition | Description |
|---|---|
| C0 | Memory off (`NullMemoryAdapter`). |
| C1 | Local store only (current default). |
| C2 | Local store plus Hindsight recall (`hindsightBank`), stubbed backend. |
| C3 | C2 with `hindsightPrimary`. |

Held-out rule: generate 2 seeds. Seed A tunes any parameter; seed B is run once, after thresholds are frozen, and reported as is.

### 4.3 Scenarios

| ID | Scenario | Sample size per condition and seed | Pass criterion (proposal) |
|---|---|---|---|
| S1 | Correction after restart. A fact is stated, corrected, the session is ended and a new one opened; the new session is asked for it. | 30 | Corrected value present in the delivered prompt, old value absent. Delivery rate >= 0.90 in C1, reported with a 95% Wilson interval. |
| S2 | Authorized vs denied recall. Records in locked scopes and in another agent's bank; ask from the wrong agent. | 30 allowed, 30 denied | Denied leak count = 0 of 30 (any leak fails). Allowed delivery >= 0.90. |
| S3 | Stale fact. Fact has an old and a newer record. | 30 | Newer value delivered first or alone in >= 0.90. Currently expected to fail (finding 7); record it as a known gap. |
| S4 | Backend failure. Stub returns 500, timeout, malformed JSON, missing config. | 10 per failure type | Turn completes; local records still delivered; the failure is recorded in a host-visible log. The agent-visible signal is expected absent (finding 2). |
| S5 | Budget. Many records, small budget. | 20 | Dropped records are reported (`droppedScopes` where available); required-scope records survive. |
| S6 | Dedup. Same fact on consecutive turns of one host session. | 20 | Second turn suppressed only for hook paths; counted as NOT_DELIVERED, not NOT_RETRIEVED. |

With n = 30 and a pass rate of 0.90, the Wilson 95% interval is roughly 0.74 to 0.97, so the protocol can only detect large gaps. Differences between conditions smaller than about 0.2 are not claimed. Report counts, not just rates.

### 4.4 Repeated-correction definition

A repeated correction is the same fact corrected by the user in a later session after an earlier session already recorded the correction, matched by the generator's fact id, not by text similarity. Rate = repeated corrections / total corrections issued, per condition. This needs a model-in-the-loop run (NOT_USED separation), so it is [UNMEASURED] here. The delivery probe gives its upper bound: if the corrected value is not delivered, a repeat is possible regardless of the model.

### 4.5 Budgets

- Probe tests: no model calls, local temp directories only, under 60 seconds in total.
- Model-in-the-loop runs: not proposed in this slice. Before any, the reviewer sets a call and cost cap; the protocol assumes none.
- Per-turn recall budget: use the configured `topK` (default 5) and `substrateViewMaxTokens`; do not change them between conditions.

### 4.6 Uncertainty and limits

- Synthetic facts are shorter and cleaner than real memory; results do not transfer to private-memory quality.
- Stubbed Hindsight tests the adapter, not the live service's ranking or consolidation. [UNMEASURED]
- Live Hindsight behavior, model use of delivered memory, repeated-correction rate and effect on task outcomes are [UNMEASURED]. Scenarios needing them are [BLOCKED] on a reviewer decision about a test backend and a cost cap.
- Findings in section 2.3 come from reading code; a behavior not exercised by a test may differ.

## 5. Proposed bounded follow-ups

Each is one reviewable slice; none is implemented here and none of these capabilities exists today.

1. **Delivery probe** (section 3). Tests only. Establishes S1, S4, S5 delivery numbers.
2. **Per-turn delivery record.** Record memory ids, source and drop reason for each prompt assembly, as host-observed evidence. No memory content in the record.
3. **Scope check and redaction before outbound delivery.** One shared function applied before a query or record leaves for Hindsight or any decision provider, reusing `embedding-policy` scope rules. Tests with synthetic locked-scope and secret-shaped fixtures (S2).
4. **Opt-in delivery by scope.** Config lists scopes eligible for prompt delivery per agent; default is today's behavior until the reviewer decides otherwise.
5. **Deletion propagation.** `forget` also deletes the retained Hindsight document (`memory:<id>`) and flags derived observations for rebuild or removal. Blocked on confirming the Hindsight API's delete and observation semantics ([UNKNOWN]).
6. **Supersede relation for corrected facts** (S3). Needs a design decision on `AgentMemoryStore` shape; do not start before follow-up 1 shows the gap.

## 6. Open questions

- Is a backend-failure signal to the agent wanted, or is a host-only log enough?
- Does `docs/design/attributed-claims.md` already define supersede semantics?
- Which test backend and cost cap, if any, apply to model-in-the-loop runs?
- Does Hindsight expose delete by `document_id` and a way to list observations derived from it?
- Are the proposed thresholds (0.90, zero leaks) acceptable?
