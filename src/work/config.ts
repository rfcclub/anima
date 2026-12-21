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
<<<<<<< HEAD
}

/**
 * A named provider profile (issue #740): a provider and model, its own concurrency and session caps, and at most
 * one alternate. A profile never carries a key, token, base URL or account; those stay in the secret store and are
 * referenced by the provider name only.
 */
export interface WorkProfile {
  provider: string;
  model: string;
  /** Maximum simultaneous sessions on this profile; absent means only the host-wide cap applies. */
  maxConcurrentSessions?: number;
  /** Session caps for a work pinned to this profile; absent keys keep the host defaults. */
  caps?: Partial<WorkCaps>;
  /** The profile a work switches to after repeated `provider_error` sessions. */
  alternate?: string;
  /** Consecutive `provider_error` sessions before the switch. Defaults to 2. */
  alternateAfter?: number;
}

/**
 * The host-configured capacity of one provider plan (issue #740): shared by every profile that names the provider,
 * so two profiles on a one-request plan cannot each reserve the one slot.
 */
export interface WorkProviderCaps {
  /** Maximum simultaneous sessions on this provider, across every profile that uses it. */
  maxConcurrentSessions: number;
}

export interface WorkProfiles {
  defaultProfile: string;
  profiles: Record<string, WorkProfile>;
=======
>>>>>>> origin/pr-784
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
<<<<<<< HEAD
  /** The name of the profile a work is pinned to; absent when no profiles are configured. */
  profile?: string;
  /** Every configured profile; absent when none are configured (the single host-wide pair is the default). */
  profiles?: WorkProfiles;
  /** Per-provider capacity, keyed by provider name; absent means no pool narrower than the host's own. */
  providerCaps?: Record<string, WorkProviderCaps>;
=======
>>>>>>> origin/pr-784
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
<<<<<<< HEAD
  /** Named provider profiles; absent means the single configured pair is the default and nothing else. */
  profiles?: WorkProfiles;
  /** Per-provider session capacity shared by every profile that names the provider. */
  providerCaps?: Record<string, WorkProviderCaps>;
}

/** The issue label that names a profile at creation time: `profile:<name>`. */
export const PROFILE_LABEL = /^profile:(.*)$/s;

/** The profile name an issue's labels request, or null when no label has the `profile:` prefix. Any text after the prefix is returned as is, so a malformed name never resolves and the caller blocks it. */
export function profileNameFromLabels(labels: readonly string[] | null | undefined): string | null {
  if (!Array.isArray(labels)) return null;
  for (const label of labels) {
    const match = typeof label === "string" ? PROFILE_LABEL.exec(label) : null;
    if (match) return match[1]!;
  }
  return null;
}

/** A profile's own caps over the host's: absent keys keep the host value (issue #740). */
function resolveCaps(base: WorkCaps, over: Partial<WorkCaps> | undefined): WorkCaps {
  if (over !== undefined && (typeof over !== "object" || over === null || Array.isArray(over))) {
    throw new RangeError("work profile caps must be an object");
  }
  const merged = { ...base };
  for (const key of Object.keys(over ?? {})) {
    if ((LEGACY_CAP_KEYS as readonly string[]).includes(key)) continue;
    if (!(CAP_KEYS as string[]).includes(key)) throw new RangeError(`unknown work cap ${key}`);
  }
  for (const key of CAP_KEYS) {
    const value = (over as Record<string, unknown> | undefined)?.[key];
    if (value !== undefined) merged[key] = value as number;
  }
  return checkCaps(merged);
}

function checkProfiles(value: unknown, hostCaps: WorkCaps): WorkProfiles {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RangeError("work profiles must be an object");
  const raw = value as Record<string, unknown>;
  const defaultProfile = checkName("defaultProfile", raw.defaultProfile);
  const map = raw.profiles;
  if (typeof map !== "object" || map === null || Array.isArray(map)) throw new RangeError("work profiles must hold a profiles object");
  const profiles: Record<string, WorkProfile> = {};
  for (const [name, entry] of Object.entries(map as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new RangeError(`work profile ${JSON.stringify(name)} is not a plain name`);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new RangeError(`work profile ${name} must be an object`);
    const profile = entry as Record<string, unknown>;
    for (const key of Object.keys(profile)) {
      if (!["provider", "model", "maxConcurrentSessions", "caps", "alternate", "alternateAfter"].includes(key)) {
        throw new RangeError(`unknown field work profile ${name}.${key}`);
      }
    }
    const out: WorkProfile = {
      provider: checkName("profile provider", profile.provider),
      model: checkName("profile model", profile.model),
    };
    if (profile.maxConcurrentSessions !== undefined) {
      out.maxConcurrentSessions = checkPositiveInteger("maxConcurrentSessions", profile.maxConcurrentSessions);
    }
    if (profile.caps !== undefined) out.caps = resolveCaps(hostCaps, profile.caps as Partial<WorkCaps>);
    if (profile.alternate !== undefined) {
      if (typeof profile.alternate !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(profile.alternate)) {
        throw new RangeError(`work profile ${name} alternate is not a plain name`);
      }
      out.alternate = profile.alternate;
    }
    if (profile.alternateAfter !== undefined) out.alternateAfter = checkPositiveInteger("alternateAfter", profile.alternateAfter);
    profiles[name] = out;
  }
  if (!Object.hasOwn(profiles, defaultProfile)) throw new RangeError(`work defaultProfile ${defaultProfile} is not a configured profile`);
  for (const [name, profile] of Object.entries(profiles)) {
    if (profile.alternate !== undefined && !Object.hasOwn(profiles, profile.alternate)) {
      throw new RangeError(`work profile ${name} alternate ${profile.alternate} is not a configured profile`);
    }
  }
  return { defaultProfile, profiles };
}

function checkProviderCaps(value: unknown): Record<string, WorkProviderCaps> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RangeError("work providerCaps must be an object");
  const out: Record<string, WorkProviderCaps> = {};
  for (const [provider, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(provider)) throw new RangeError(`work providerCaps ${JSON.stringify(provider)} is not a plain provider name`);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new RangeError(`work providerCaps.${provider} must be an object`);
    for (const key of Object.keys(entry as Record<string, unknown>)) {
      if (key !== "maxConcurrentSessions") throw new RangeError(`unknown field work providerCaps.${provider}.${key}`);
    }
    out[provider] = {
      maxConcurrentSessions: checkPositiveInteger("maxConcurrentSessions", (entry as Record<string, unknown>).maxConcurrentSessions),
    };
  }
  return out;
}

/**
 * The profile a work is pinned to. With no profiles configured the host-wide pair is the default and every work
 * keeps today's behaviour. An unknown label name is refused, never silently replaced by the default.
 *
 * The `name` of a config without a `profiles` map is the placeholder `"default"`, which is NOT the stored profile
 * name: `works.profile` stays NULL for every such work (see `WorkStore.createWork`), because a stored name must
 * always name a configured profile. Code deciding which profile a work runs on therefore reads the pair through
 * `profileFor(config, work.profile ?? null)` and never compares a stored profile name with `profileFor(config).name`.
 */
export function profileFor(config: WorkConfig, name?: string | null): {
  name: string;
  provider: string;
  model: string;
  caps: WorkCaps;
  alternate?: string;
  alternateAfter: number;
  maxConcurrentSessions?: number;
} {
  if (!config.profiles) {
    if (name) throw new RangeError(`unknown work profile ${name}`);
    return {
      name: "default", provider: config.provider, model: config.model, caps: config.caps, alternateAfter: 0,
    };
  }
  const wanted = name ?? config.profiles.defaultProfile;
  // An own-property lookup: a label or alternate named `constructor`, `toString` or `hasOwnProperty` would
  // otherwise read a member of Object.prototype and be accepted as a configured profile.
  const profile = Object.hasOwn(config.profiles.profiles, wanted) ? config.profiles.profiles[wanted] : undefined;
  if (!profile) throw new RangeError(`unknown work profile ${wanted}`);
  return {
    name: wanted, provider: profile.provider, model: profile.model,
    caps: resolveCaps(config.caps, profile.caps),
    ...(profile.alternate !== undefined ? { alternate: profile.alternate } : {}),
    alternateAfter: profile.alternateAfter ?? 2,
    ...(profile.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: profile.maxConcurrentSessions } : {}),
  };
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
=======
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
>>>>>>> origin/pr-784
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
  const profiles = input.profiles === undefined ? undefined : checkProfiles(input.profiles, caps);
  const providerCaps = input.providerCaps === undefined ? undefined : checkProviderCaps(input.providerCaps);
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
<<<<<<< HEAD
    ...(profiles ? { profiles } : {}),
    ...(providerCaps ? { providerCaps } : {}),
=======
>>>>>>> origin/pr-784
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
