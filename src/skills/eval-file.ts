/**
 * Disk-level entry point for a skill eval: read a skill and its eval set from the
 * repository, run the measurement through a caller-supplied provider (the agent's
 * own configured model), and store the result next to the skill for the
 * inline/on-demand gate.
 *
 * Nothing here writes memory, inboxes or the work queue. The only file written is
 * the skill's own `eval.json` / `<skill>.eval.json` result.
 */
import { basename, dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import yaml from "js-yaml";
import type { Provider } from "../providers/interface";
import {
  runSkillActivationEval,
  type SkillEvalQuery,
  type SkillEvalReport,
  type SkillEvalSubject,
} from "./eval";
import { recordSkillEval, skillEvalPath, storedEntryFromReport } from "./eval-store";

/** A skill file's name, description and (for a wrapper skill) the tool it exists to call. */
export interface SkillFileSubject extends SkillEvalSubject {
  path: string;
}

/**
 * The name a skill file goes by: its frontmatter `name` when present, else the
 * directory for a `skills/<name>/SKILL.md` skill, else the file's stem. Falling back
 * to the literal `SKILL` would measure an activation of a name no turn can call.
 */
export function skillNameFromPath(skillPath: string): string {
  return basename(skillPath) === "SKILL.md"
    ? basename(dirname(skillPath))
    : basename(skillPath, ".md");
}

/** Read `skills/<name>.md` (or `skills/<name>/SKILL.md`) as an eval subject. */
export async function readSkillSubject(
  skillPath: string,
  overrides: { tool?: string; descriptionOverride?: string } = {},
): Promise<SkillFileSubject> {
  const raw = await readFile(skillPath, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error(`${skillPath}: no YAML frontmatter`);
  const frontmatter = (yaml.load(match[1]) ?? {}) as Record<string, unknown>;
  const name = typeof frontmatter.name === "string" ? frontmatter.name : skillNameFromPath(skillPath);
  const description = typeof frontmatter.description === "string" ? frontmatter.description : "";
  if (!description) throw new Error(`${skillPath}: no description in frontmatter`);
  // The tool a wrapper skill exists to call is declared explicitly (`--tool`), never
  // guessed from the advisory `allowed-tools` list: a wrong guess would misreport the
  // skill as redundant.
  return {
    path: skillPath,
    name,
    description,
    ...(overrides.tool ? { tool: overrides.tool } : {}),
    ...(overrides.descriptionOverride ? { descriptionOverride: overrides.descriptionOverride } : {}),
  };
}

/** Read an eval set (`[{query, should_trigger}]`, JSON, also accepting a bare top-level array). */
export async function readEvalSet(path: string): Promise<SkillEvalQuery[]> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { queries?: unknown }).queries;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${path}: expected a non-empty list of queries`);
  return list.map((item, index) => {
    const record = item as Record<string, unknown>;
    if (!record || typeof record.query !== "string" || typeof record.should_trigger !== "boolean") {
      throw new Error(`${path}: query ${index} must have a string "query" and a boolean "should_trigger"`);
    }
    return { query: record.query, should_trigger: record.should_trigger };
  });
}

export interface RunSkillEvalFileOptions {
  skillPath: string;
  evalSetPath: string;
  provider: Provider;
  agent: string;
  model: string;
  /** The provider the eval is pinned to; part of the stored key when known. */
  providerId?: string;
  runsPerQuery?: number;
  maxRuns?: number;
  tool?: string;
  descriptionOverride?: string;
  /** Store the result (default true). A dry run measures without recording. */
  record?: boolean;
}

/** Run an eval set read from disk; store the result unless this is a dry run. */
export async function runSkillEvalFile(options: RunSkillEvalFileOptions): Promise<SkillEvalReport> {
  const subject = await readSkillSubject(options.skillPath, {
    tool: options.tool,
    descriptionOverride: options.descriptionOverride,
  });
  const evalSet = await readEvalSet(options.evalSetPath);
  const report = await runSkillActivationEval({
    skill: subject,
    evalSet,
    provider: options.provider,
    agent: options.agent,
    model: options.model,
    ...(options.providerId ? { providerId: options.providerId } : {}),
    runsPerQuery: options.runsPerQuery,
    maxRuns: options.maxRuns,
  });
  if (options.record !== false) {
    await recordSkillEval(subject.path, options.model, storedEntryFromReport(report), options.providerId);
  }
  return report;
}

/** The skill file for a declared name, from a root's `skills/` directory (plain or directory skill). */
export function skillPathCandidates(root: string, name: string): string[] {
  return [join(root, "skills", `${name}.md`), join(root, "skills", name, "SKILL.md")];
}

/** The stored result path a skill file uses (re-exported for callers that print it). */
export { skillEvalPath };

/** One line naming the outcome, the rates and where the result went. */
export function evalResultLine(report: SkillEvalReport, skillPath: string): string {
  const { positives_passing, positives_total, negatives_passing, negatives_total } = report.summary;
  const status = report.passed ? "PASS" : "FAIL";
  const redundant = report.redundant ? " — redundant: the tool is called directly" : "";
  // Incomplete evidence is named, so a FAIL is not mistaken for a measured no.
  const incomplete = report.complete_evidence
    ? ""
    : " — incomplete evidence: the set needs both should-trigger and near-miss queries";
  const mismatch = report.model_mismatch
    ? ` — answered by ${report.observed_models.join(", ")} instead of ${report.model}`
    : "";
  // A run the deadline or a cancellation ended is named: an interrupted run is not a no.
  const interrupted = report.timed_out_runs > 0
    ? ` — ${report.timed_out_runs} run(s) interrupted before the model finished`
    : "";
  return [
    `${report.skill} on ${report.model}: ${status}${redundant}${incomplete}${mismatch}${interrupted}`,
    `positives ${positives_passing}/${positives_total}, negatives ${negatives_passing}/${negatives_total}`,
    `result: ${skillEvalPath(skillPath)}`,
  ].join(" — ");
}
