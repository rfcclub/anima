/**
 * Skill activation eval (agentskills.io "optimizing descriptions"). A skill whose body is
 * on-demand is loaded only when the model decides to load it; this runner measures that
 * decision instead of assuming it.
 *
 * One run = one provider call with the shipped catalog (name + description) and the
 * activation tool, stopped at the first tool call. A run is recorded as `activated`
 * (the activation tool fired), `direct_tool` (the tool a wrapper skill exists to call fired)
 * or `other`. Nothing here writes memory, inboxes or the work queue: the runner has no
 * store handles at all, and the only tools a run sees are the activation tool and, for a
 * wrapper skill, its own tool.
 */
import { createHash } from "node:crypto";
import type { Provider, ProviderRequest, ProviderToolDefinition } from "../providers/interface";
import { isAsyncGenerator } from "../utils/async-generator";

/** Name of the tool a run must call to load a skill's body. */
export const ACTIVATE_TOOL = "activate_skill";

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
  /** Runs per query; the measured run used 3. */
  runsPerQuery?: number;
  /** Total runs a single eval may spend; stops early when reached. */
  maxRuns?: number;
  threshold?: number;
  /** Overrides the shipped catalog line for the skill (a description override). */
  catalogLine?: string;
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
  threshold: number;
  runs_per_query: number;
  /** True when the run budget stopped the eval before every query got its runs. */
  truncated: boolean;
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
export function renderEvalCatalog(subject: SkillEvalSubject): string {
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
    ? [activationTool(), { name: subject.tool, description: `Search long-term memory.`, parameters: { type: "object", properties: {} } }]
    : [activationTool()];
}

/** The system prompt a run sees: the catalog and the activation protocol, never a body. */
export function buildEvalSystem(subject: SkillEvalSubject, catalogLine?: string): string {
  return [
    `# Skills`,
    `Skills are loaded on demand. Their catalog is below; a skill's body is loaded by calling ${ACTIVATE_TOOL}.`,
    ``,
    catalogLine ?? renderEvalCatalog(subject),
  ].join("\n");
}

/** Classify the first tool call of a run. */
function classify(toolNames: string[], subject: SkillEvalSubject): SkillEvalOutcome {
  if (toolNames.length === 0) return "other";
  if (toolNames.includes(ACTIVATE_TOOL)) return "activated";
  if (subject.tool && toolNames.includes(subject.tool)) return "direct_tool";
  return "other";
}

/** One run: one provider call, stopped at its first tool call. */
async function runOnce(
  options: SkillEvalOptions,
  subject: SkillEvalSubject,
  query: SkillEvalQuery,
): Promise<SkillEvalOutcome> {
  const request: ProviderRequest = {
    agent: options.agent,
    mode: "plan",
    model: options.model,
    system: buildEvalSystem(subject, options.catalogLine),
    messages: [{ role: "user", content: query.query }],
    tools: evalTools(subject),
    signal: options.signal,
  };
  const answer = options.provider.query(request);
  if (isAsyncGenerator<never>(answer)) {
    for await (const chunk of answer as AsyncGenerator<{ type: string; tool_call?: { name: string }; tool_use?: { name: string } }>) {
      if (chunk.type === "tool_call" || chunk.type === "tool_use") {
        const name = chunk.tool_call?.name ?? chunk.tool_use?.name;
        // Return from inside the loop: the generator is closed and nothing after the
        // first tool call is read.
        return classify(name ? [name] : [], subject);
      }
    }
    return "other";
  }
  const response = await answer;
  return classify((response.tool_calls ?? []).map((call) => call.name), subject);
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
  let spent = 0;

  for (const query of options.evalSet) {
    const counts = { activated: 0, direct_tool: 0, other: 0 };
    let runs = 0;
    while (runs < runsPerQuery && spent < budget) {
      if (options.signal?.aborted) break;
      counts[await runOnce(options, subject, query)]++;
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

  return {
    skill: subject.name,
    description,
    description_hash: hashDescription(description),
    model: options.model,
    threshold,
    runs_per_query: runsPerQuery,
    truncated: spent >= budget && results.some((result) => result.runs < runsPerQuery),
    queries: results,
    summary: {
      positives_passing: positives.filter((result) => result.pass).length,
      positives_total: positives.length,
      negatives_passing: negatives.filter((result) => result.pass).length,
      negatives_total: negatives.length,
    },
    passed: results.length > 0 && results.every((result) => result.pass),
    redundant: Boolean(subject.tool) && directCalls > activations,
  };
}
