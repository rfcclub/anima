/**
 * Skill activation eval (agentskills.io "optimizing descriptions"). A skill whose body is
 * on-demand is loaded only when the model decides to load it; this runner measures that
 * decision instead of assuming it.
 *
 * One run = one provider call with the shipped catalog (name + description) and the
 * activation tool, stopped at the first complete tool call. A run is recorded as
 * `activated` (the activation tool fired *for the measured skill*), `direct_tool` (the
 * tool a wrapper skill exists to call fired) or `other`. Nothing here writes memory,
 * inboxes or the work queue: the runner has no store handles at all, and the only tools a
 * run sees are the activation tool and, for a wrapper skill, its own tool.
 */
import { createHash } from "node:crypto";
import type {
  Provider,
  ProviderChunk,
  ProviderRequest,
  ProviderResponse,
  ProviderToolCall,
  ProviderToolDefinition,
} from "../providers/interface";
import { isAsyncGenerator } from "../utils/async-generator";
import { ACTIVATE_TOOL } from "./activation";

export { ACTIVATE_TOOL };

/** The activation threshold: a query passes a positive label at or above this rate. */
export const ACTIVATION_THRESHOLD = 0.5;

export interface SkillEvalQuery {
  query: string;
  should_trigger: boolean;
}

/** The skill under measurement — the body is never sent, only its name and description. */
export interface SkillEvalSubject {
  name: string;
  description: string;
  /** For a wrapper skill: the tool the skill exists to make the agent call. */
  tool?: string;
  /** Variants to compare against the current description (automatic rewrites are out of scope). */
  descriptionOverride?: string;
}

export interface SkillEvalOptions {
  skill: SkillEvalSubject;
  evalSet: SkillEvalQuery[];
  provider: Provider;
  agent: string;
  model: string;
  /**
   * Identity of the provider/model the eval is pinned to, for the stored receipt. A
   * caller must hand in a provider without a failover chain: a substituted model may not
   * earn a receipt for the configured one.
   */
  providerId?: string;
  /** Runs per query; the measured run used 3. */
  runsPerQuery?: number;
  /** Total runs a single eval may spend; stops early when reached. */
  maxRuns?: number;
  threshold?: number;
  signal?: AbortSignal;
  /**
   * Wall-clock limit for a single run. A provider that streams without ever making a
   * tool call, or that never answers, would otherwise hang the whole eval (#685
   * review); an interrupted run is reported, never counted as a pass.
   */
  runTimeoutMs?: number;
}

export type SkillEvalOutcome = "activated" | "direct_tool" | "other";

export interface SkillEvalQueryResult {
  query: string;
  should_trigger: boolean;
  runs: number;
  activated: number;
  direct_tool: number;
  other: number;
  /** Runs the deadline (or a cancellation) ended before the model finished. */
  timed_out: number;
  /** (activated + direct_tool) / runs — a direct tool call is a success for a wrapper skill. */
  activation_rate: number;
  pass: boolean;
}

export interface SkillEvalSummary {
  positives_passing: number;
  positives_total: number;
  negatives_passing: number;
  negatives_total: number;
}

export interface SkillEvalReport {
  skill: string;
  description: string;
  /** Ties the report to this description text: a changed description invalidates it. */
  description_hash: string;
  model: string;
  /** The provider the eval ran against, when known. */
  provider?: string;
  threshold: number;
  runs_per_query: number;
  /** True when the run budget stopped the eval before every query got its runs. */
  truncated: boolean;
  /**
   * The set needs positive and near-miss cases before it can justify a switch: a
   * negative-only set would let a provider that always does nothing pass.
   */
  complete_evidence: boolean;
  /** Models that actually answered, when the provider reports them. */
  observed_models: string[];
  /** A run was answered by a model other than the pinned one: no receipt. */
  model_mismatch: boolean;
  /** Runs a deadline or a cancellation ended before the model finished. */
  timed_out_runs: number;
  queries: SkillEvalQueryResult[];
  summary: SkillEvalSummary;
  passed: boolean;
  /** The skill is a wrapper whose tool was called directly: the skill adds a redundant step. */
  redundant: boolean;
}

/** Stable hash of a description, so a stored result can be tied to the exact text. */
export function hashDescription(description: string): string {
  return createHash("sha256").update(description.trim()).digest("hex");
}

/** The compact catalog the agent sees for the skill under measurement. */
function renderEvalCatalog(subject: SkillEvalSubject): string {
  const description = subject.descriptionOverride ?? subject.description;
  return `- ${subject.name}: ${description}`;
}

function activationTool(): ProviderToolDefinition {
  return {
    name: ACTIVATE_TOOL,
    description: "Load the body of a skill listed in the catalog. Call this before following the skill.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The skill name from the catalog." } },
      required: ["name"],
    },
  };
}

function evalTools(subject: SkillEvalSubject): ProviderToolDefinition[] {
  return subject.tool
    // The wrapper's tool is offered by name only: the eval measures whether the agent
    // reaches for it instead of loading the skill, so a description copied from one
    // particular skill (memory search) would bias the measurement.
    ? [activationTool(), { name: subject.tool, description: `The tool this skill exists to call.`, parameters: { type: "object", properties: {} } }]
    : [activationTool()];
}

/** The system prompt a run sees: the catalog and the activation protocol, never a body. */
function buildEvalSystem(subject: SkillEvalSubject): string {
  return [
    `# Skills`,
    `Skills are loaded on demand. Their catalog is below; a skill's body is loaded by calling ${ACTIVATE_TOOL}.`,
    ``,
    renderEvalCatalog(subject),
  ].join("\n");
}

/** The skill an activation call asks for, or "" when the arguments do not name one. */
function activatedName(call: ProviderToolCall): string {
  try {
    const args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    return typeof args.name === "string" ? args.name : "";
  } catch {
    return "";
  }
}

/**
 * Classify the first tool call of a run. Only that call counts: a wrong-target
 * activation, or an unrelated call followed by an activation, is not an activation of the
 * measured skill.
 */
function classify(call: ProviderToolCall | undefined, subject: SkillEvalSubject): SkillEvalOutcome {
  if (!call) return "other";
  // A wrapper's own tool is checked first: if that tool happens to be the activation
  // tool, a direct call is the redundancy the eval is meant to report, not an
  // activation of the measured skill.
  if (subject.tool && call.name === subject.tool) return "direct_tool";
  if (call.name === ACTIVATE_TOOL && activatedName(call) === subject.name) return "activated";
  return "other";
}

/** The deadline a single run gets when the caller names none. */
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;

interface RunOutcome {
  outcome: SkillEvalOutcome;
  /** The model the provider says answered, when it says so. */
  observedModel?: string;
  /** The deadline or a cancellation ended the run before the model finished. */
  timedOut?: boolean;
}

/**
 * A run's bound: a wall-clock timer plus the caller's signal. A provider that streams
 * forever without a tool call, or never answers, must not hang the eval (#685 review);
 * the same bound is handed to the provider so a cooperative one stops too.
 */
interface RunDeadline {
  /** The signal handed to the provider. */
  signal: AbortSignal;
  /** Resolves as `DEADLINE` when the timer fires or the caller cancels. */
  expired: Promise<Deadline>;
  /** Stop the timer and the caller listener. Called when the run ends. */
  clear(): void;
}

function runDeadline(caller: AbortSignal | undefined, timeoutMs: number): RunDeadline {
  const controller = new AbortController();
  let fire!: () => void;
  const expired = new Promise<Deadline>((resolve) => { fire = () => resolve(DEADLINE); });
  const onBound = () => {
    controller.abort();
    fire();
  };
  const timer = setTimeout(onBound, timeoutMs);
  if (caller) {
    if (caller.aborted) onBound();
    else caller.addEventListener("abort", onBound, { once: true });
  }
  return {
    signal: controller.signal,
    expired,
    clear() {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onBound);
    },
  };
}

/** One run: one provider call, stopped at its first complete tool call or the deadline. */
async function runOnce(
  options: SkillEvalOptions,
  subject: SkillEvalSubject,
  query: SkillEvalQuery,
  timeoutMs: number,
): Promise<RunOutcome> {
  const deadline = runDeadline(options.signal, timeoutMs);
  try {
    const request: ProviderRequest = {
      agent: options.agent,
      mode: "plan",
      model: options.model,
      system: buildEvalSystem(subject),
      messages: [{ role: "user", content: query.query }],
      tools: evalTools(subject),
      signal: deadline.signal,
    };

    // A provider that throws synchronously (an unreachable endpoint, a bad config)
    // must not take the whole eval down: the run is unfinished, never a measurement.
    let answer: ReturnType<Provider["query"]>;
    try {
      answer = options.provider.query(request);
    } catch {
      return timedOut(undefined);
    }
    if (isAsyncGenerator<ProviderChunk>(answer)) {
      // A streamed run reports its model on a usage chunk, so every chunk is inspected
      // for one: a provider that falls back to another model must not slip past the
      // mismatch check just because it streams.
      let observedModel: string | undefined;
      const iterator = answer[Symbol.asyncIterator]();
      try {
        for (;;) {
          // Every read is bounded by the deadline: a provider that stalls between
          // chunks (or never yields one) is stopped instead of hanging the eval, and
          // the run is reported as unfinished rather than measured.
          const next = await Promise.race([iterator.next(), deadline.expired]);
          if (next === DEADLINE) return timedOut(observedModel);
          if (next.done) break;
          const chunk = next.value;
          // A provider-reported error chunk is treated like any other stream
          // failure: the run is unfinished, not a measurement.
          if (chunk.type === "error") return timedOut(observedModel);
          if (chunk.usage?.model) observedModel = chunk.usage.model;
          if (chunk.type === "tool_call" || chunk.type === "tool_use") {
            // The first tool call decides the outcome, but we must keep reading
            // until the deadline or the end of the stream so a trailing usage
            // chunk (provider-internal model fallback) is not lost.
            const outcome = classify(chunk.tool_call ?? chunk.tool_use, subject);
            for (;;) {
              const tail = await Promise.race([iterator.next(), deadline.expired]);
              if (tail === DEADLINE) return { outcome, ...(observedModel ? { observedModel } : {}) };
              if (tail.done) break;
              const tailChunk = tail.value;
              if (tailChunk.usage?.model) observedModel = tailChunk.usage.model;
            }
            return { outcome, ...(observedModel ? { observedModel } : {}) };
          }
        }
      } catch {
        // A read that fails is an unfinished run, not a measurement: a provider error
        // mid-stream, a deadline that fired or a caller cancellation all leave the run
        // unfinished, exactly like a non-streamed rejection. Nothing crashes the eval.
        return timedOut(observedModel);
      } finally {
        // The stream is abandoned either way: close it so the provider can release it.
        // Never awaited: a generator suspended on a read that never settles would
        // otherwise block its own close and hang the eval again.
        closeStream(iterator);
      }
      if (deadline.signal.aborted) return timedOut(observedModel);
      return { outcome: "other", ...(observedModel ? { observedModel } : {}) };
    }

    // The non-streamed path: race the answer against the deadline, so a provider that
    // never resolves is stopped instead of hanging the eval.
    const pending = answer as Promise<ProviderResponse>;
    // A late rejection must not become an unhandled rejection once the race is over.
    pending.catch(() => {});
    const response = (await Promise.race([
      // A rejection (the provider errored) is an unfinished run, exactly like a
      // deadline: catching it here keeps one failed call from aborting the eval.
      pending.then((value: ProviderResponse) => value, () => DEADLINE),
      deadline.expired,
    ])) as ProviderResponse | Deadline;
    if (response === DEADLINE) return timedOut(undefined);
    // Only the first call is classified, exactly like the streamed path.
    return {
      outcome: classify(response.tool_calls?.[0], subject),
      observedModel: response.usage?.model,
    };
  } finally {
    deadline.clear();
  }
}

const DEADLINE: unique symbol = Symbol.for("anima.eval.deadline");
type Deadline = typeof DEADLINE;

/** An interrupted run: reported, never counted as an activation or a pass. */
function timedOut(observedModel: string | undefined): RunOutcome {
  return { outcome: "other", timedOut: true, ...(observedModel ? { observedModel } : {}) };
}

/** Close a streamed answer's iterator, ignoring a provider that fails while closing. */
async function closeStream(iterator: AsyncIterator<ProviderChunk>): Promise<void> {
  try {
    await iterator.return?.();
  } catch { /* the stream is being abandoned; its close error is not the measurement */ }
}

/**
 * Measure how often the agent activates the skill for each query in the set. Every run is
 * a fresh provider call; the eval stops when the run budget is spent.
 */
export async function runSkillActivationEval(options: SkillEvalOptions): Promise<SkillEvalReport> {
  const requestedRuns = options.runsPerQuery ?? 3;
  // A fractional count (3.7) would run 4 times yet never satisfy runs === runsPerQuery:
  // floor it, and fall back to the default for a non-finite value.
  const runsPerQuery = Number.isFinite(requestedRuns) ? Math.max(1, Math.floor(requestedRuns)) : 3;
  const threshold = options.threshold ?? ACTIVATION_THRESHOLD;
  const timeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  // A deadline that is not a positive, finite number would disable the bound entirely.
  const runTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RUN_TIMEOUT_MS;
  const budget = options.maxRuns ?? Number.POSITIVE_INFINITY;
  const subject = options.skill;
  const results: SkillEvalQueryResult[] = [];
  const observedModels = new Set<string>();
  let spent = 0;

  for (const query of options.evalSet) {
    const counts = { activated: 0, direct_tool: 0, other: 0, timed_out: 0 };
    let runs = 0;
    while (runs < runsPerQuery && spent < budget) {
      if (options.signal?.aborted) break;
      const run = await runOnce(options, subject, query, runTimeout);
      if (run.observedModel) observedModels.add(run.observedModel);
      // An interrupted run is reported as such and costs its budget, so it can never
      // count toward a pass.
      counts[run.timedOut ? "timed_out" : run.outcome]++;
      runs++;
      spent++;
    }
    const rate = runs === 0 ? 0 : (counts.activated + counts.direct_tool) / runs;
    results.push({
      query: query.query,
      should_trigger: query.should_trigger,
      runs,
      ...counts,
      activation_rate: rate,
      // Incomplete evidence never passes: a truncated query, or one whose runs were
      // ended at the deadline, cannot justify a switch.
      pass: runs === runsPerQuery && counts.timed_out === 0
        ? (query.should_trigger ? rate >= threshold : counts.activated + counts.direct_tool === 0)
        : false,
    });
  }

  const positives = results.filter((result) => result.should_trigger);
  const negatives = results.filter((result) => !result.should_trigger);
  const description = subject.descriptionOverride ?? subject.description;
  // Only a should-trigger query is evidence of redundancy: a direct call on a near
  // miss is a false positive, not the skill being bypassed where it was needed.
  const directCalls = positives.reduce((sum, result) => sum + result.direct_tool, 0);
  const timedOutRuns = results.reduce((sum, result) => sum + result.timed_out, 0);
  const truncated = spent >= budget && results.some((result) => result.runs < runsPerQuery);
  const completeEvidence = positives.length > 0 && negatives.length > 0;
  const modelMismatch = [...observedModels].some((model) => model !== options.model);

  return {
    skill: subject.name,
    description,
    description_hash: hashDescription(description),
    model: options.model,
    ...(options.providerId ? { provider: options.providerId } : {}),
    threshold,
    runs_per_query: runsPerQuery,
    truncated,
    complete_evidence: completeEvidence,
    observed_models: [...observedModels],
    model_mismatch: modelMismatch,
    timed_out_runs: timedOutRuns,
    queries: results,
    summary: {
      positives_passing: positives.filter((result) => result.pass).length,
      positives_total: positives.length,
      negatives_passing: negatives.filter((result) => result.pass).length,
      negatives_total: negatives.length,
    },
    // A negative-only set, a truncated run, an interrupted run or an answer from
    // another model is not evidence that the switch is safe.
    passed: completeEvidence && !truncated && !modelMismatch && timedOutRuns === 0
      && results.every((result) => result.pass),
    // A wrapper skill is redundant as soon as its tool is called directly: the agent
    // reached the tool without the skill, so the skill only adds a step to ignore.
    redundant: Boolean(subject.tool) && directCalls > 0,
  };
}
