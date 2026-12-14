/**
 * Work settings for the castle work loop (anima #135, WL-9): the pinned author and model, and the bounds of
 * one session. Budget is granted to an agent, not to a work (rfcclub/anima#776): a work record carries no
 * session-count or total-time allowance, so spending budget never ends a work.
 *
 * A missing, non-finite or non-positive limit is rejected, never defaulted.
 */

import type { SkillsConfig } from "../skills/types";

export interface WorkCaps {
  /** Consecutive revise rounds without a new pull request head before a work with an open pull request is blocked. */
  maxStalledRounds: number;
  /** Provider/tool-loop iterations per session. */
  maxIterationsPerSession: number;
  /** Wall time of one session. */
  sessionWallMs: number;
}

/** Budget granted to one agent so that it can run (rfcclub/anima#776). It is never attached to a work. */
export interface BudgetConfig {
  /** The grant an agent starts with, in session execution time. */
  defaultGrantMs: number;
  /** The largest single request granted without a person. */
  ceilingMs: number;
  /** How many requests in a row may be granted automatically while each shows progress. */
  autoGrantMax: number;
  /** After the automatic grants are used up, how many more the orchestrating agent may grant. */
  orchestratorGrantMax: number;
}

export interface WorkConfig {
  author: string;
  provider: string;
  model: string;
  /** Optional stronger exploration model for native prewalk (#276); swaps to `provider`/`model` on first mutation. */
  walker?: { provider: string; model: string };
  externalAdapter: "off" | "low";
  /** Opt-in silent tool-argument repairs for near-misses (rfcclub/anima#277). Off by default. */
  silentToolRepairs?: boolean;
  /** Optional Agent Skills (agentskills.io) configuration for work sessions (rfcclub/anima#274). Clean profile by default. */
  skills?: SkillsConfig;
  caps: WorkCaps;
  budget: BudgetConfig;
}

export const DEFAULT_CAPS: Readonly<WorkCaps> = Object.freeze({
  maxStalledRounds: 3,
  maxIterationsPerSession: 5,
  sessionWallMs: 10 * 60_000,
});

/** Defaults from the approved intent (#776): five hours a grant, three automatic requests in a row. */
export const DEFAULT_BUDGET: Readonly<BudgetConfig> = Object.freeze({
  defaultGrantMs: 5 * 60 * 60_000,
  ceilingMs: 5 * 60 * 60_000,
  autoGrantMax: 3,
  orchestratorGrantMax: 2,
});

const CAP_KEYS = Object.keys(DEFAULT_CAPS) as Array<keyof WorkCaps>;
const BUDGET_KEYS = Object.keys(DEFAULT_BUDGET) as Array<keyof BudgetConfig>;
/** Per-work allowance keys that older records still carry; they are read, never enforced (rfcclub/anima#776). */
const LEGACY_CAP_KEYS = ["maxSessions", "workWallMs", "maxContinuations"] as const;
// Bun and Node use a signed 32-bit millisecond delay for setTimeout.
const MAX_SESSION_WALL_MS = 2_147_483_647;

function checkPositiveInteger(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`work ${name} must be a finite positive integer, got ${String(value)}`);
  }
  return value;
}

function checkCaps(caps: WorkCaps): WorkCaps {
  const out = {} as WorkCaps;
  for (const key of CAP_KEYS) out[key] = checkPositiveInteger(`cap ${key}`, caps[key]);
  if (out.sessionWallMs > MAX_SESSION_WALL_MS) {
    throw new RangeError(`work cap sessionWallMs exceeds the timer maximum (${MAX_SESSION_WALL_MS} ms)`);
  }
  return out;
}

function checkBudget(budget: BudgetConfig): BudgetConfig {
  const out = {} as BudgetConfig;
  for (const key of BUDGET_KEYS) out[key] = checkPositiveInteger(`budget ${key}`, budget[key]);
  if (out.ceilingMs > out.defaultGrantMs) {
    throw new RangeError(`work budget ceilingMs (${out.ceilingMs}) exceeds defaultGrantMs (${out.defaultGrantMs})`);
  }
  return out;
}

function checkName(name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new RangeError(`work ${name} must be a non-empty string`);
  return value;
}

function checkOptionalBoolean(name: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new RangeError(`work ${name} must be a boolean`);
  return value;
}

function checkOptionalStringArray(name: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RangeError(`work ${name} must be an array of strings`);
  }
  return [...value];
}

export function checkSkillsConfig(value: unknown): SkillsConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError("work skills must be an object");
  }
  const raw = value as Record<string, unknown>;
  const enabled = checkOptionalBoolean("skills.enabled", raw.enabled);
  const projectDirs = checkOptionalStringArray("skills.projectDirs", raw.projectDirs);
  const userDirs = checkOptionalStringArray("skills.userDirs", raw.userDirs);
  const enabledSkills = checkOptionalStringArray("skills.enabledSkills", raw.enabledSkills);
  const trustedWorkspace = checkOptionalBoolean("skills.trustedWorkspace", raw.trustedWorkspace) ?? false;
  const cleanProfile = checkOptionalBoolean("skills.cleanProfile", raw.cleanProfile) ?? true;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(projectDirs !== undefined ? { projectDirs } : {}),
    ...(userDirs !== undefined ? { userDirs } : {}),
    ...(enabledSkills !== undefined ? { enabledSkills } : {}),
    trustedWorkspace,
    cleanProfile,
  };
}

/** Initial author, from the approved intent (#135 rev2): Finn on the Agnes model, no fallback. */
export const DEFAULT_AUTHOR = { author: "finn", provider: "agnes", model: "agnes-3.0-flash" } as const;

export interface WorkConfigInput {
  author?: string;
  provider?: string;
  model?: string;
  walker?: { provider: string; model: string };
  externalAdapter?: "off" | "low";
  silentToolRepairs?: boolean;
  skills?: SkillsConfig;
  caps?: Partial<WorkCaps>;
  budget?: Partial<BudgetConfig>;
}

/**
 * Builds a complete, validated config. Omitted fields take the defaults; supplied ones must be valid.
 *
 * A deployment config written before #776 still names a per-work allowance (`maxSessions`, `workWallMs`,
 * `maxContinuations`). Those keys are accepted and dropped rather than rejected, so an existing config keeps
 * loading while a work no longer carries an allowance; the budget is what bounds an agent.
 */
export function loadWorkConfig(input: WorkConfigInput = {}): WorkConfig {
  if (input.caps !== undefined && (typeof input.caps !== "object" || input.caps === null || Array.isArray(input.caps))) {
    throw new RangeError("work caps must be an object");
  }
  const givenCaps = input.caps ?? {};
  for (const key of Object.keys(givenCaps)) {
    if ((LEGACY_CAP_KEYS as readonly string[]).includes(key)) continue;
    if (!(CAP_KEYS as string[]).includes(key)) throw new RangeError(`unknown work cap ${key}`);
  }
  const givenBudget = input.budget ?? {};
  for (const key of Object.keys(givenBudget)) {
    if (!(BUDGET_KEYS as string[]).includes(key)) throw new RangeError(`unknown work budget ${key}`);
  }
  const capsOnly = Object.fromEntries(Object.entries(givenCaps).filter(([key]) => (CAP_KEYS as string[]).includes(key)));
  const caps = checkCaps({ ...DEFAULT_CAPS, ...capsOnly });
  const budget = checkBudget({ ...DEFAULT_BUDGET, ...givenBudget });
  const externalAdapter = input.externalAdapter === undefined ? "off" : input.externalAdapter;
  if (externalAdapter !== "off" && externalAdapter !== "low") throw new RangeError("work externalAdapter must be off or low");
  if (input.silentToolRepairs !== undefined && typeof input.silentToolRepairs !== "boolean") {
    throw new RangeError("work silentToolRepairs must be a boolean");
  }
  let walker: { provider: string; model: string } | undefined;
  if (input.walker !== undefined) {
    if (typeof input.walker !== "object" || input.walker === null || Array.isArray(input.walker)) {
      throw new RangeError("work walker must be an object");
    }
    walker = {
      provider: checkName("walker provider", input.walker.provider),
      model: checkName("walker model", input.walker.model),
    };
  }
  const skills = checkSkillsConfig(input.skills);
  return {
    author: checkName("author", input.author ?? DEFAULT_AUTHOR.author),
    provider: checkName("provider", input.provider ?? DEFAULT_AUTHOR.provider),
    model: checkName("model", input.model ?? DEFAULT_AUTHOR.model),
    ...(walker ? { walker } : {}),
    externalAdapter,
    silentToolRepairs: input.silentToolRepairs ?? false,
    ...(skills ? { skills } : {}),
    caps,
    budget,
  };
}

/**
 * Reads persisted caps. Records written before #776 also carry a per-work allowance (`maxSessions`, `workWallMs`)
 * and `maxContinuations`; they are read and dropped, so an old record stays readable and carries no allowance.
 * Records that predate `maxStalledRounds` take its default.
 */
export function parseStoredCaps(json: string): WorkCaps {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new RangeError("stored work caps are not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) throw new RangeError("stored work caps are not an object");
  const stored = raw as Record<string, unknown>;
  return checkCaps({
    ...stored,
    ...(!Object.hasOwn(stored, "maxStalledRounds") ? { maxStalledRounds: DEFAULT_CAPS.maxStalledRounds } : {}),
  } as unknown as WorkCaps);
}

/** True for a stored record that still holds a per-work allowance: the store drops it once, on open. */
export function hasLegacyAllowance(json: string): boolean {
  try {
    const raw = JSON.parse(json) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return false;
    return LEGACY_CAP_KEYS.some((key) => Object.hasOwn(raw, key));
  } catch {
    return false;
  }
}

/**
 * The base branch a work's repository is based on (anima #372). A repository named in `repoBases` uses its own
 * base (matched without regard to case); every other repository keeps the configured default. There is no
 * auto-detection: a base that is wrong or has no tracking upstream still fails closed.
 */
export function baseForRepo(repoBases: Record<string, string> | undefined, fallback: string, repo: string): string {
  return repoBases?.[repo.toLowerCase()] ?? fallback;
}
