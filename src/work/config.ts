/**
 * Work settings for the castle work loop (anima #135, WL-9): the pinned author and
 * model, and the finite execution caps. Defaults are materialised into every work
 * record; a missing, non-finite or non-positive limit is rejected, never defaulted.
 */

export interface WorkCaps {
  /** Execution sessions per work, revise sessions and failed sessions included. */
  maxSessions: number;
  /** Additional original allowances after a trusted limit stop. */
  maxContinuations: number;
  /** Consecutive revise rounds without a new pull request head before a work with an open pull request is blocked. */
  maxStalledRounds: number;
  /** Provider/tool-loop iterations per session. */
  maxIterationsPerSession: number;
  /** Wall time of one session. */
  sessionWallMs: number;
  /** Execution wall time of the sessions before the first publish; once a pull request is recorded only sessionWallMs and maxSessions bound a work. */
  workWallMs: number;
}

/**
 * Execution budget held by an agent rather than by a work (rfcclub/anima#776). The unit is session execution
 * time: a work keeps only the bounds of one session, and running out of budget asks for more instead of
 * ending the work.
 */
export interface BudgetConfig {
  /** Budget an agent is granted the first time it is asked to run. */
  defaultGrantMs: number;
  /** The most one request may ask for without a person deciding. */
  ceilingMs: number;
  /** Automatic grants allowed in a row after each other before a person is needed. */
  autoGrantsInARow: number;
  /** Grants one orchestrating agent may approve without the owner, after the automatic ones stop. */
  orchestratorGrants: number;
}

export const DEFAULT_BUDGET: Readonly<BudgetConfig> = Object.freeze({
  defaultGrantMs: 5 * 60 * 60_000,
  ceilingMs: 5 * 60 * 60_000,
  autoGrantsInARow: 3,
  orchestratorGrants: 2,
});

export interface WorkConfig {
  author: string;
  provider: string;
  model: string;
  externalAdapter: "off" | "low";
  caps: WorkCaps;
  budget: BudgetConfig;
}

export const DEFAULT_CAPS: Readonly<WorkCaps> = Object.freeze({
  maxSessions: 3,
  maxContinuations: 2,
  maxStalledRounds: 3,
  maxIterationsPerSession: 5,
  sessionWallMs: 10 * 60_000,
  workWallMs: 30 * 60_000,
});

const CAP_KEYS = Object.keys(DEFAULT_CAPS) as Array<keyof WorkCaps>;
// Bun and Node use a signed 32-bit millisecond delay for setTimeout.
const MAX_SESSION_WALL_MS = 2_147_483_647;

function checkCap(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`work cap ${name} must be a finite positive integer, got ${String(value)}`);
  }
  return value;
}

function checkCaps(caps: WorkCaps): WorkCaps {
  const out = {} as WorkCaps;
  for (const key of CAP_KEYS) out[key] = checkCap(key, caps[key]);
  if (out.sessionWallMs > MAX_SESSION_WALL_MS) {
    throw new RangeError(`work cap sessionWallMs exceeds the timer maximum (${MAX_SESSION_WALL_MS} ms)`);
  }
  // rfcclub/anima#776: workWallMs no longer bounds a work, so the ordering constraint between it and
  // sessionWallMs has no meaning. Both stay validated as positive integers for stored-record compatibility.
  return out;
}

function checkName(name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new RangeError(`work ${name} must be a non-empty string`);
  return value;
}

/** Initial author, from the approved intent (#135 rev2): Finn on the Agnes model, no fallback. */
export const DEFAULT_AUTHOR = { author: "finn", provider: "agnes", model: "agnes-3.0-flash" } as const;

export interface WorkConfigInput {
  author?: string;
  provider?: string;
  model?: string;
  externalAdapter?: "off" | "low";
  caps?: Partial<WorkCaps>;
  budget?: Partial<BudgetConfig>;
}

function checkBudget(given: Partial<BudgetConfig>): BudgetConfig {
  const BUDGET_KEYS = Object.keys(DEFAULT_BUDGET) as Array<keyof BudgetConfig>;
  for (const key of Object.keys(given)) {
    if (!(BUDGET_KEYS as string[]).includes(key)) throw new RangeError(`unknown work budget field ${key}`);
  }
  const out = { ...DEFAULT_BUDGET, ...given } as BudgetConfig;
  for (const key of BUDGET_KEYS) {
    if (!Number.isSafeInteger(out[key]) || out[key] <= 0) {
      throw new RangeError(`work budget ${key} must be a finite positive integer, got ${String(out[key])}`);
    }
  }
  return out;
}

/** Builds a complete, validated config. Omitted fields take the defaults; supplied ones must be valid. */
export function loadWorkConfig(input: WorkConfigInput = {}): WorkConfig {
  const given = input.caps ?? {};
  for (const key of Object.keys(given)) {
    if (!(CAP_KEYS as string[]).includes(key)) throw new RangeError(`unknown work cap ${key}`);
  }
  const caps = checkCaps({ ...DEFAULT_CAPS, ...given });
  const externalAdapter = input.externalAdapter === undefined ? "off" : input.externalAdapter;
  if (externalAdapter !== "off" && externalAdapter !== "low") throw new RangeError("work externalAdapter must be off or low");
  return {
    author: checkName("author", input.author ?? DEFAULT_AUTHOR.author),
    provider: checkName("provider", input.provider ?? DEFAULT_AUTHOR.provider),
    model: checkName("model", input.model ?? DEFAULT_AUTHOR.model),
    externalAdapter,
    caps,
    budget: checkBudget(input.budget ?? {}),
  };
}

/** Reads persisted caps. Legacy records predate maxContinuations and maxStalledRounds; all other keys must be present. */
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
    ...(!Object.hasOwn(stored, "maxContinuations") ? { maxContinuations: DEFAULT_CAPS.maxContinuations } : {}),
    ...(!Object.hasOwn(stored, "maxStalledRounds") ? { maxStalledRounds: DEFAULT_CAPS.maxStalledRounds } : {}),
  } as unknown as WorkCaps);
}

/**
 * The base branch a work's repository is based on (anima #372). A repository named in `repoBases` uses its own
 * base (matched without regard to case); every other repository keeps the configured default. There is no
 * auto-detection: a base that is wrong or has no tracking upstream still fails closed.
 */
export function baseForRepo(repoBases: Record<string, string> | undefined, fallback: string, repo: string): string {
  return repoBases?.[repo.toLowerCase()] ?? fallback;
}
