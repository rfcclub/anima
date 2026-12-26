/**
 * The bounded preparation run of the proactive background trial (#1344).
 *
 * For one admitted occurrence and its budget reservation, it runs a fresh session that either concludes silent or
 * writes a candidate to the ledger. Nothing here can reach the owner: the runner is handed a prompt, a bounded
 * read-only context and a tool set that holds one read of that same context and nothing else. A `would_deliver`
 * candidate is the terminal shadow outcome; delivery is a later slice.
 *
 * The decisions (may it run, what does a completion keep, how does a result settle) are the gdp-wired rules in
 * `proactive-runner-rules.ts`. This file wires them to the ledger, the sources and the runner, and never retries a
 * run: once the runner has started, its effects are ambiguous and the occurrence ends terminal.
 *
 * Privacy: owner text goes to the runner only. Logs and the ledger detail carry counts and fixed reason codes, and
 * the run transcript is not stored or handed to any memory.
 */

import {
  boundText,
  type CandidateRevision,
  type CandidateStateName,
  type PreparationOutcome,
  type ProactiveCandidate,
  type ProactiveLedger,
} from "./proactive-ledger";
import type { BudgetAmounts } from "./proactive-trigger-config";
import { generationIsCurrent } from "./proactive-trigger-rules";
import { admitRun, completionKind, settlementState, withinLimits } from "./proactive-runner-rules";

/** The only context sources a run may read. Anything else is ignored, never read. */
export const ALLOWED_SOURCES = ["identity", "recent_conversation", "corrected_preferences", "open_work"] as const;
export type ContextSourceName = (typeof ALLOWED_SOURCES)[number];

export const DEFAULT_MAX_CONTEXT_BYTES = 8192;
const LEASE_SLACK_MS = 30_000;

export interface ContextItem {
  text: string;
  /** When the item was written, in epoch milliseconds. */
  at: number;
  /** The agent the item belongs to. An item of another agent fails the run. */
  agentId: string;
}

export interface ContextSource {
  read(scope: { agentId: string; channel: string }): Promise<ContextItem[]>;
}

export type ContextSources = Partial<Record<ContextSourceName, ContextSource>>;

export interface ContextEntry {
  source: ContextSourceName;
  at: number;
  text: string;
}

export interface ContextBundle {
  entries: readonly ContextEntry[];
  bytes: number;
  /** True when items were dropped to fit the byte cap. */
  truncated: boolean;
  droppedItems: number;
  /** Allowed sources that were not configured, so their context is absent. */
  missing: readonly ContextSourceName[];
}

export type ToolResult = { ok: true; entries: readonly ContextEntry[] } | { ok: false; reason: "denied" | "unknown-source" };

/** The whole tool set of a run: one read of the already loaded context. No send, no write, no other read. */
export interface ScopedTools {
  readonly names: readonly ["read_source"];
  call(name: string, args?: { source?: string }): Promise<ToolResult>;
}

export interface RunUsage {
  calls?: number;
  tokens?: number;
}

export interface RunnerInput {
  prompt: string;
  context: ContextBundle;
  tools: ScopedTools;
  limits: BudgetAmounts;
  signal: AbortSignal;
  /** Reports usage while running, so a stopped run is charged what it used. */
  reportUsage(usage: RunUsage): void;
}

export type RunnerResult =
  | { kind: "output"; text: string; usage?: RunUsage }
  | { kind: "refusal"; usage?: RunUsage };

export interface PreparationAgentRunner {
  run(input: RunnerInput): Promise<RunnerResult>;
}

export interface PreparationDeps {
  ledger: ProactiveLedger;
  runner: PreparationAgentRunner;
  sources: ContextSources;
  scope: { agentId: string; channel: string; triggerKind: string };
  clock?: { now(): number };
  /** Cancels the run while it prepares. */
  signal?: AbortSignal;
  maxContextBytes?: number;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  log?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export type PreparationReport =
  | { ran: false; reason: "not-found" | "terminal" | "scope-mismatch" | "stale-generation" | "held" | "already-claimed"; candidate?: ProactiveCandidate }
  | {
      ran: boolean;
      outcome: CandidateStateName;
      detail: string;
      candidate: ProactiveCandidate;
      contextTruncated: boolean;
      missingContext: readonly ContextSourceName[];
    };

/** Result kinds of `proactive-runner-rules.ts`. */
const KIND = { silent: 0, candidate: 1, refusal: 2, provider: 3, parse: 4, source: 5, permission: 6, limit: 7, cancelled: 8, stale: 9 } as const;

const STATE_OF_CODE: Record<number, PreparationOutcome> = {
  3: "silent",
  4: "refused",
  5: "failed",
  6: "budget_blocked",
  7: "would_deliver",
  10: "cancelled",
};

/**
 * The preparation prompt. Silence is a normal result with no required output. It is written for this run and does
 * not reuse the Castle reflection turn prompt, which pushes toward taking an action.
 */
export function buildPreparationPrompt(context: ContextBundle): string {
  const lines = [
    "You are looking back, in the background, over what you know about the owner. Nobody is waiting for an answer.",
    "You cannot send a message, change anything or act. Your only possible output is this reply.",
    "Doing nothing is a normal and expected result. Most runs end with nothing to say, and that is a good result.",
    "Prepare something only if the context clearly shows that one concrete thing would help the owner and has a reason to be raised now.",
    "Reply with one JSON object and nothing else:",
    '  {"result":"silent"}  when there is nothing worth raising;',
    '  {"result":"candidate","summary":"...","whyNow":"...","decisionNeeded":"..."}  (decisionNeeded is optional);',
    '  {"result":"refuse"}  when you decline to prepare anything.',
  ];
  if (context.truncated) lines.push(`Note: ${context.droppedItems} older context item(s) were left out to fit the size cap.`);
  if (context.missing.length > 0) lines.push(`Note: no context was available from: ${context.missing.join(", ")}.`);
  lines.push("", "Context, each item with its source and time:");
  for (const entry of context.entries) lines.push(`[${entry.source} @ ${new Date(entry.at).toISOString()}] ${entry.text}`);
  if (context.entries.length === 0) lines.push("(none)");
  return lines.join("\n");
}

type LoadResult = { ok: true; bundle: ContextBundle } | { ok: false; detail: string };

/** Reads the allowlisted sources for one scope. A read failure or another agent's item fails the load; nothing is filled in. */
export async function loadContext(
  sources: ContextSources,
  scope: { agentId: string; channel: string },
  maxBytes: number,
): Promise<LoadResult> {
  const entries: ContextEntry[] = [];
  const missing: ContextSourceName[] = [];
  let bytes = 0;
  let dropped = 0;
  for (const name of ALLOWED_SOURCES) {
    const source = sources[name];
    if (!source) {
      missing.push(name);
      continue;
    }
    let items: ContextItem[];
    try {
      items = await source.read({ agentId: scope.agentId, channel: scope.channel });
    } catch {
      return { ok: false, detail: `source_unavailable:${name}` };
    }
    if (!Array.isArray(items)) return { ok: false, detail: `source_unavailable:${name}` };
    for (const item of items) {
      if (item.agentId !== scope.agentId) return { ok: false, detail: `foreign_data:${name}` };
      const size = Buffer.byteLength(item.text, "utf8");
      if (bytes + size > maxBytes) {
        dropped += 1;
        continue;
      }
      bytes += size;
      entries.push({ source: name, at: item.at, text: item.text });
    }
  }
  return { ok: true, bundle: Object.freeze({ entries: Object.freeze(entries), bytes, truncated: dropped > 0, droppedItems: dropped, missing: Object.freeze(missing) }) };
}

/** The tool set of a run: it can read the loaded context by source name, and every other name is denied and counted. */
export function createScopedTools(bundle: ContextBundle, onDenied: () => void): ScopedTools {
  return Object.freeze({
    names: ["read_source"] as const,
    async call(name: string, args?: { source?: string }): Promise<ToolResult> {
      if (name !== "read_source") {
        onDenied();
        return { ok: false, reason: "denied" };
      }
      const source = args?.source;
      if (!source || !(ALLOWED_SOURCES as readonly string[]).includes(source)) return { ok: false, reason: "unknown-source" };
      return { ok: true, entries: bundle.entries.filter((entry) => entry.source === source) };
    },
  });
}

type Parsed =
  | { kind: typeof KIND.silent }
  | { kind: typeof KIND.refusal }
  | { kind: typeof KIND.candidate; summary: string; whyNow: string; decisionNeeded: string | null }
  | { kind: typeof KIND.parse; detail: string };

/** Parses the model reply. Anything that is not one of the three shapes is a parse failure, never silence. */
export function parseRunOutput(text: string): Parsed {
  const body = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { kind: KIND.parse, detail: "parse_failure" };
  }
  if (!value || typeof value !== "object") return { kind: KIND.parse, detail: "parse_failure" };
  const record = value as Record<string, unknown>;
  if (record.result === "silent") return { kind: KIND.silent };
  if (record.result === "refuse") return { kind: KIND.refusal };
  if (record.result !== "candidate") return { kind: KIND.parse, detail: "parse_failure" };
  const { summary, whyNow, decisionNeeded } = record;
  if (typeof summary !== "string" || typeof whyNow !== "string" || !summary.trim() || !whyNow.trim()) {
    return { kind: KIND.parse, detail: "parse_failure" };
  }
  if (decisionNeeded !== undefined && decisionNeeded !== null && typeof decisionNeeded !== "string") return { kind: KIND.parse, detail: "parse_failure" };
  try {
    return {
      kind: KIND.candidate,
      summary: boundText(summary, "preparedSummary"),
      whyNow: boundText(whyNow, "whyNow"),
      decisionNeeded: decisionNeeded ? boundText(decisionNeeded, "decisionNeeded") : null,
    };
  } catch {
    return { kind: KIND.parse, detail: "unsafe_text" };
  }
}

/**
 * Runs one preparation for an admitted occurrence. It verifies scope and owner generation before running and again
 * before the fenced completion, settles the budget reservation on every outcome, and never retries.
 */
export async function runPreparation(deps: PreparationDeps, occurrenceKey: string): Promise<PreparationReport> {
  const { ledger } = deps;
  const clock = deps.clock ?? Date;
  const startedAt = clock.now();
  const candidate = ledger.get(occurrenceKey);
  if (!candidate) return { ran: false, reason: "not-found" };
  if (candidate.state !== "pending" && candidate.state !== "held") return { ran: false, reason: "terminal", candidate };

  const scopeMatch = (c: ProactiveCandidate) =>
    c.agentId === deps.scope.agentId && c.channel === deps.scope.channel && c.triggerKind === deps.scope.triggerKind ? 1 : 0;
  const currentGeneration = () => generationIsCurrent(candidate.ownerGeneration, ledger.ownerActivity(deps.scope.agentId, deps.scope.channel)?.generation ?? 0);

  if (scopeMatch(candidate) !== 1) return { ran: false, reason: "scope-mismatch", candidate };
  if (currentGeneration() !== 1) {
    const cancelled = ledger.cancelOccurrence(occurrenceKey, startedAt);
    return { ran: false, reason: "stale-generation", ...(cancelled.ok ? { candidate: cancelled.candidate } : { candidate }) };
  }

  const reservation = ledger.reservation(occurrenceKey);
  const reservationHeld = reservation?.status === "reserved" ? 1 : 0;
  const leaseMs = (reservation?.timeMs ?? 0) + LEASE_SLACK_MS;
  const claim = ledger.claim(occurrenceKey, "preparation", { now: startedAt, leaseMs });
  if (!claim.ok) return { ran: false, reason: claim.reason === "not-found" ? "not-found" : claim.reason, candidate };
  const generation = claim.claim.generation;

  const zero: BudgetAmounts = { calls: 0, tokens: 0, timeMs: 0 };
  let missing: readonly ContextSourceName[] = [];
  let truncated = false;
  let ranRunner = false;

  /** Re-verifies, then settles with the fenced completion. */
  const finish = (kind: number, detail: string, usage: BudgetAmounts | undefined, cancelledByCaller: boolean, revision?: CandidateRevision): PreparationReport => {
    const latest = ledger.get(occurrenceKey) ?? candidate;
    const finalKind = completionKind(kind, scopeMatch(latest), currentGeneration(), cancelledByCaller ? 1 : 0);
    const outcome = STATE_OF_CODE[settlementState(finalKind)]!;
    const notes = [finalKind === kind ? detail : finalKind === KIND.stale ? "stale_generation" : "cancelled"];
    if (truncated) notes.push("context_truncated");
    if (missing.length > 0) notes.push("context_missing");
    const kept = finalKind === KIND.candidate ? revision : undefined;
    const written = ledger.settlePreparation(occurrenceKey, generation, outcome, clock.now(), usage, {
      detail: notes.join("+"),
      ...(kept ? { revision: kept } : {}),
    });
    const settled = written.ok ? written.candidate : (ledger.get(occurrenceKey) ?? latest);
    deps.log?.("info", "proactive preparation settled", {
      type: "proactive_preparation_settled",
      occurrenceKey,
      outcome: settled.state,
      detail: notes.join("+"),
      settled: written.ok,
    });
    return {
      ran: ranRunner,
      outcome: settled.state,
      detail: settled.outcomeDetail ?? notes.join("+"),
      candidate: settled,
      contextTruncated: truncated,
      missingContext: missing,
    };
  };

  if (admitRun(scopeMatch(candidate), currentGeneration(), reservationHeld, 1) !== 1) {
    // Scope and generation held a moment ago, so the missing piece is the reservation: a run needs its own budget.
    return finish(reservationHeld !== 1 ? KIND.limit : KIND.stale, reservationHeld !== 1 ? "no_reservation" : "stale_generation", zero, false);
  }

  const loaded = await loadContext(deps.sources, deps.scope, deps.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES);
  if (!loaded.ok) return finish(KIND.source, loaded.detail, zero, false);
  const bundle = loaded.bundle;
  missing = bundle.missing;
  truncated = bundle.truncated;

  const limits: BudgetAmounts = { calls: reservation!.calls, tokens: reservation!.tokens, timeMs: reservation!.timeMs };
  const controller = new AbortController();
  let stop: { kind: number; detail: string } | null = null;
  const halt = (kind: number, detail: string) => {
    if (stop) return;
    stop = { kind, detail };
    controller.abort();
  };
  const onCallerAbort = () => halt(KIND.cancelled, "cancelled");
  if (deps.signal?.aborted) onCallerAbort();
  else deps.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const setT = deps.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT = deps.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const timer = setT(() => halt(KIND.provider, "time_limit"), limits.timeMs);
  const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("stopped"))));
  stopped.catch(() => {});

  let denied = 0;
  let reported: RunUsage | null = null;
  const reportUsage = (usage: RunUsage) => {
    reported = usage;
    if (withinLimits(usage.tokens ?? 0, limits.tokens, usage.calls ?? 1, limits.calls) !== 1) halt(KIND.limit, "limit_exceeded");
  };
  const tools = createScopedTools(bundle, () => { denied += 1; });

  let result: RunnerResult | null = null;
  let threw = false;
  if (!stop) {
    ranRunner = true;
    try {
      result = await Promise.race([
        deps.runner.run({ prompt: buildPreparationPrompt(bundle), context: bundle, tools, limits, signal: controller.signal, reportUsage }),
        stopped,
      ]);
    } catch {
      threw = true;
    }
  }
  clearT(timer);
  deps.signal?.removeEventListener("abort", onCallerAbort);

  const final = result?.usage ?? reported;
  const usageOf = (u: RunUsage | null | undefined): BudgetAmounts | undefined =>
    !ranRunner ? zero : u && typeof u.tokens === "number" ? { calls: u.calls ?? 1, tokens: u.tokens, timeMs: Math.max(0, clock.now() - startedAt) } : undefined;
  const usage = usageOf(final as RunUsage | null);
  const halted = stop as { kind: number; detail: string } | null;

  if (halted) return finish(halted.kind, halted.detail, usage, halted.kind === KIND.cancelled);
  if (threw || !result) return finish(KIND.provider, "provider_error", usage, false);
  if (denied > 0) return finish(KIND.permission, "permission_denied", usage, false);
  if (usage && withinLimits(usage.tokens, limits.tokens, usage.calls, limits.calls) !== 1) return finish(KIND.limit, "limit_exceeded", usage, false);
  if (result.kind === "refusal") return finish(KIND.refusal, "refusal", usage, false);
  const parsed = parseRunOutput(result.text);
  if (parsed.kind === KIND.parse) return finish(KIND.parse, parsed.detail, usage, false);
  if (parsed.kind === KIND.silent) return finish(KIND.silent, "silent", usage, false);
  if (parsed.kind === KIND.refusal) return finish(KIND.refusal, "refusal", usage, false);
  return finish(KIND.candidate, "candidate", usage, false, {
    preparedSummary: parsed.summary,
    whyNow: parsed.whyNow,
    decisionNeeded: parsed.decisionNeeded,
    sourceVersion: candidate.sourceVersion + 1,
  });
}
