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
}

export type SkillEvalOutcome = "activated" | "direct_tool" | "other";

export interface SkillEvalQueryResult {
  query: string;
  should_trigger: boolean;
  runs: number;
  activated: number;
  direct_tool: number;
  other: number;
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

interface RunOutcome {
  outcome: SkillEvalOutcome;
  /** The model the provider says answered, when it says so. */
  observedModel?: string;
}

/** One run: one provider call, stopped at its first complete tool call. */
async function runOnce(
  options: SkillEvalOptions,
  subject: SkillEvalSubject,
  query: SkillEvalQuery,
): Promise<RunOutcome> {
  const request: ProviderRequest = {
    agent: options.agent,
    mode: "plan",
    model: options.model,
    system: buildEvalSystem(subject),
    messages: [{ role: "user", content: query.query }],
    tools: evalTools(subject),
    signal: options.signal,
  };
  const answer = options.provider.query(request);
  if (isAsyncGenerator<ProviderChunk>(answer)) {
    // A streamed run reports its model on a usage chunk, so every chunk is inspected
    // for one: a provider that falls back to another model must not slip past the
    // mismatch check just because it streams.
    let observedModel: string | undefined;
    for await (const chunk of answer) {
      if (chunk.usage?.model) observedModel = chunk.usage.model;
      if (chunk.type === "tool_call" || chunk.type === "tool_use") {
        // Return from inside the loop: the generator is closed and nothing after the
        // first complete tool call is read.
        return {
          outcome: classify(chunk.tool_call ?? chunk.tool_use, subject),
          ...(observedModel ? { observedModel } : {}),
        };
      }
    }
    return { outcome: "other", ...(observedModel ? { observedModel } : {}) };
  }
  const response = await (answer as Promise<ProviderResponse>);
  // Only the first call is classified, exactly like the streamed path.
  return {
    outcome: classify(response.tool_calls?.[0], subject),
    observedModel: response.usage?.model,
  };
}

/**
 * Measure how often the agent activates the skill for each query in the set. Every run is
 * a fresh provider call; the eval stops when the run budget is spent.
 */
export async function runSkillActivationEval(options: SkillEvalOptions): Promise<SkillEvalReport> {
  const runsPerQuery = Math.max(1, options.runsPerQuery ?? 3);
  const threshold = options.threshold ?? ACTIVATION_THRESHOLD;
  const budget = options.maxRuns ?? Number.POSITIVE_INFINITY;
  const subject = options.skill;
  const results: SkillEvalQueryResult[] = [];
  const observedModels = new Set<string>();
  let spent = 0;

  for (const query of options.evalSet) {
    const counts = { activated: 0, direct_tool: 0, other: 0 };
    let runs = 0;
    while (runs < runsPerQuery && spent < budget) {
      if (options.signal?.aborted) break;
      const run = await runOnce(options, subject, query);
      if (run.observedModel) observedModels.add(run.observedModel);
      counts[run.outcome]++;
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
      // Incomplete evidence never passes: a truncated query cannot justify a switch.
      pass: runs === runsPerQuery
        ? (query.should_trigger ? rate >= threshold : counts.activated + counts.direct_tool === 0)
        : false,
    });
  }

  const positives = results.filter((result) => result.should_trigger);
  const negatives = results.filter((result) => !result.should_trigger);
  const description = subject.descriptionOverride ?? subject.description;
  const directCalls = results.reduce((sum, result) => sum + result.direct_tool, 0);
  const activations = results.reduce((sum, result) => sum + result.activated, 0);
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
    queries: results,
    summary: {
      positives_passing: positives.filter((result) => result.pass).length,
      positives_total: positives.length,
      negatives_passing: negatives.filter((result) => result.pass).length,
      negatives_total: negatives.length,
    },
    // A negative-only set, a truncated run or an answer from another model is not
    // evidence that the switch is safe.
    passed: completeEvidence && !truncated && !modelMismatch && results.every((result) => result.pass),
    redundant: Boolean(subject.tool) && directCalls > activations,
  };
}
