/**
 * Stored skill eval results. A result lives next to the skill it measured
 * (`<skill>.eval.json` beside `SKILL.md` / `<skill>.md`) and is keyed by the
 * provider and model that produced it, because trigger behaviour is
 * model-specific and two providers may expose the same model name. Each entry
 * carries the hash of the description it measured, so editing the description
 * invalidates it.
 *
 * `recordSkillEval` is the only writer. The gate below is a pure reader; it
 * writes nothing, and anything it cannot validate keeps the skill inline.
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

/**
 * The key a result is stored under. The provider is part of the key whenever it is
 * known: two providers can expose the same model name, and a result measured on one
 * says nothing about the other.
 */
export function evalResultKey(model: string, provider?: string): string {
  return provider ? `${provider}/${model}` : model;
}

/** Message the gate emits when it declines a declaration. */
export function declineMessage(skillName: string, reason: string): string {
  return `[cartridge] ${skillName}: activation on-demand not honored (${reason}) — kept inlined`;
}

/**
 * Whether a skill may be served on-demand: a stored result for this exact model
 * (and provider, when known) whose description hash matches the current
 * description, and which passed. A malformed result fails closed.
 */
export function evalAllowsOnDemand(
  stored: StoredSkillEval | null,
  model: string | undefined,
  description: string,
  provider?: string,
): { allowed: boolean; reason?: string } {
  if (!model) return { allowed: false, reason: "no model to check the stored eval against" };
  const key = evalResultKey(model, provider);
  const entry = stored?.results?.[key];
  if (!entry) return { allowed: false, reason: `no stored eval for ${key}` };
  const invalid = validateEntry(entry);
  if (invalid) return { allowed: false, reason: `stored eval for ${key} is malformed (${invalid})` };
  if (entry.passed !== true) return { allowed: false, reason: `stored eval for ${key} did not pass` };
  if (entry.description_hash !== hashDescription(description)) {
    return { allowed: false, reason: `description changed since the stored eval for ${key}` };
  }
  return { allowed: true };
}

/** Why a stored entry cannot justify a switch, or null when it is well formed. */
function validateEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return "not an object";
  const record = entry as Record<string, unknown>;
  if (typeof record.description_hash !== "string" || record.description_hash === "") return "no description_hash";
  if (typeof record.passed !== "boolean") return "passed is not a boolean";
  if (typeof record.evaluated_at !== "string") return "no evaluated_at";
  return null;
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
  provider?: string,
): Promise<StoredSkillEval> {
  const current = (await readSkillEval(skillPath)) ?? { version: 1, results: {} };
  const next: StoredSkillEval = {
    version: 1,
    results: { ...current.results, [evalResultKey(model, provider)]: entry },
  };
  await writeFile(skillEvalPath(skillPath), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
