/**
 * Stored skill eval results. A result lives next to the skill it measured
 * (`<skill>.eval.json` beside `SKILL.md` / `<skill>.md`) and is keyed by model,
 * because trigger behaviour is model-specific. Each entry carries the hash of
 * the description it measured, so editing the description invalidates it.
 *
 * `recordSkillEval` is the only writer. The gate below is a pure reader; it
 * writes nothing.
 */
import { dirname, join, basename } from "node:path";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { hashDescription, type SkillEvalReport } from "./eval";

export interface StoredSkillEvalEntry {
  /** sha256 of the description text the eval measured (see `hashDescription`). */
  description_hash: string;
  passed: boolean;
  /** ISO timestamp of the eval run. */
  evaluated_at: string;
}

export interface StoredSkillEval {
  version: 1;
  results: Record<string, StoredSkillEvalEntry>;
}

/** The result file that belongs to a skill file (`skills/foo.md` or `skills/foo/SKILL.md`). */
export function skillEvalPath(skillPath: string): string {
  if (basename(skillPath) === "SKILL.md") {
    return join(dirname(skillPath), "eval.json");
  }
  return `${skillPath.replace(/\.md$/, "")}.eval.json`;
}

/** Message the gate emits when it declines a declaration. */
export function declineMessage(skillName: string, reason: string): string {
  return `[cartridge] ${skillName}: activation on-demand not honored (${reason}) — kept inlined`;
}

/**
 * Whether a skill may be served on-demand: a stored result for this exact model
 * whose description hash matches the current description, and which passed.
 */
export function evalAllowsOnDemand(
  stored: StoredSkillEval | null,
  model: string | undefined,
  description: string,
): { allowed: boolean; reason?: string } {
  if (!model) return { allowed: false, reason: "no model to check the stored eval against" };
  const entry = stored?.results[model];
  if (!entry) return { allowed: false, reason: `no stored eval for model ${model}` };
  if (entry.description_hash !== hashDescription(description)) {
    return { allowed: false, reason: `description changed since the stored eval for ${model}` };
  }
  if (!entry.passed) return { allowed: false, reason: `stored eval for ${model} did not pass` };
  return { allowed: true };
}

export async function readSkillEval(skillPath: string): Promise<StoredSkillEval | null> {
  const path = skillEvalPath(skillPath);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as StoredSkillEval;
    if (parsed?.version !== 1 || typeof parsed.results !== "object" || parsed.results === null) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The entry `recordSkillEval` stores for a completed eval report. */
export function storedEntryFromReport(report: SkillEvalReport): StoredSkillEvalEntry {
  return {
    description_hash: report.description_hash,
    passed: report.passed,
    evaluated_at: new Date().toISOString(),
  };
}

export async function recordSkillEval(
  skillPath: string,
  model: string,
  entry: StoredSkillEvalEntry,
): Promise<StoredSkillEval> {
  const current = (await readSkillEval(skillPath)) ?? { version: 1, results: {} };
  const next: StoredSkillEval = {
    version: 1,
    results: { ...current.results, [model]: entry },
  };
  await writeFile(skillEvalPath(skillPath), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
