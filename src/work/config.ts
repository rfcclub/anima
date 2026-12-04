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
  /** Provider/tool-loop iterations per session. */
  maxIterationsPerSession: number;
  /** Wall time of one session. */
  sessionWallMs: number;
  /** Execution wall time of the sessions before the first publish; once a pull request is recorded only sessionWallMs and maxSessions bound a work. */
  workWallMs: number;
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
}

export interface WorkConfig {
  author: string;
  provider: string;
  model: string;
  externalAdapter: "off" | "low";
  caps: WorkCaps;
  /** The name of the profile a work is pinned to; absent when no profiles are configured. */
  profile?: string;
  /** Every configured profile; absent when none are configured (the single host-wide pair is the default). */
  profiles?: WorkProfiles;
  /** Per-provider capacity, keyed by provider name; absent means no pool narrower than the host's own. */
  providerCaps?: Record<string, WorkProviderCaps>;
}

export const DEFAULT_CAPS: Readonly<WorkCaps> = Object.freeze({
  maxSessions: 3,
  maxContinuations: 2,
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
  if (out.sessionWallMs > out.workWallMs) {
    throw new RangeError(`work cap sessionWallMs (${out.sessionWallMs}) exceeds workWallMs (${out.workWallMs})`);
  }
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
  /** Named provider profiles; absent means the single configured pair is the default and nothing else. */
  profiles?: WorkProfiles;
  /** Per-provider session capacity shared by every profile that names the provider. */
  providerCaps?: Record<string, WorkProviderCaps>;
}

/** The issue label that names a profile at creation time: `profile:<name>`. */
export const PROFILE_LABEL = /^profile:([a-z0-9][a-z0-9_-]*)$/;

/** The profile name an issue's labels request, or null when no label names one. An unknown name is the caller's to refuse. */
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
  const merged = { ...base };
  for (const key of Object.keys(over ?? {})) {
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
      out.maxConcurrentSessions = checkCap("maxConcurrentSessions", profile.maxConcurrentSessions);
    }
    if (profile.caps !== undefined) out.caps = resolveCaps(hostCaps, profile.caps as Partial<WorkCaps>);
    if (profile.alternate !== undefined) {
      if (typeof profile.alternate !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(profile.alternate)) {
        throw new RangeError(`work profile ${name} alternate is not a plain name`);
      }
      out.alternate = profile.alternate;
    }
    if (profile.alternateAfter !== undefined) out.alternateAfter = checkCap("alternateAfter", profile.alternateAfter);
    profiles[name] = out;
  }
  if (!(defaultProfile in profiles)) throw new RangeError(`work defaultProfile ${defaultProfile} is not a configured profile`);
  for (const [name, profile] of Object.entries(profiles)) {
    if (profile.alternate !== undefined && !(profile.alternate in profiles)) {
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
      maxConcurrentSessions: checkCap("maxConcurrentSessions", (entry as Record<string, unknown>).maxConcurrentSessions),
    };
  }
  return out;
}

/**
 * The profile a work is pinned to. With no profiles configured the host-wide pair is the default and every work
 * keeps today's behaviour. An unknown label name is refused, never silently replaced by the default.
 */
export function profileFor(config: WorkConfig, name?: string | null): {
  name: string;
  provider: string;
  model: string;
  caps: WorkCaps;
  alternate?: string;
  alternateAfter: number;
  maxConcurrentSessions?: number;
  /** The cap of the provider plan this profile runs on, shared with every profile naming the same provider. */
  providerMaxConcurrentSessions?: number;
} {
  const providerPool = (provider: string): number | undefined => config.providerCaps?.[provider]?.maxConcurrentSessions;
  if (!config.profiles) {
    if (name) throw new RangeError(`unknown work profile ${name}`);
    const pool = providerPool(config.provider);
    return {
      name: "default", provider: config.provider, model: config.model, caps: config.caps, alternateAfter: 0,
      ...(pool !== undefined ? { providerMaxConcurrentSessions: pool } : {}),
    };
  }
  const wanted = name ?? config.profiles.defaultProfile;
  const profile = config.profiles.profiles[wanted];
  if (!profile) throw new RangeError(`unknown work profile ${wanted}`);
  const pool = providerPool(profile.provider);
  return {
    name: wanted, provider: profile.provider, model: profile.model,
    caps: resolveCaps(config.caps, profile.caps),
    ...(profile.alternate !== undefined ? { alternate: profile.alternate } : {}),
    alternateAfter: profile.alternateAfter ?? 2,
    ...(profile.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: profile.maxConcurrentSessions } : {}),
    ...(pool !== undefined ? { providerMaxConcurrentSessions: pool } : {}),
  };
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
  const profiles = input.profiles === undefined ? undefined : checkProfiles(input.profiles, caps);
  const providerCaps = input.providerCaps === undefined ? undefined : checkProviderCaps(input.providerCaps);
  return {
    author: checkName("author", input.author ?? DEFAULT_AUTHOR.author),
    provider: checkName("provider", input.provider ?? DEFAULT_AUTHOR.provider),
    model: checkName("model", input.model ?? DEFAULT_AUTHOR.model),
    externalAdapter,
    caps,
    ...(profiles ? { profiles } : {}),
    ...(providerCaps ? { providerCaps } : {}),
  };
}

/** Reads persisted caps. Legacy records predate maxContinuations; all other keys must be present. */
export function parseStoredCaps(json: string): WorkCaps {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new RangeError("stored work caps are not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) throw new RangeError("stored work caps are not an object");
  const stored = raw as Record<string, unknown>;
  return checkCaps({ ...stored, ...(!Object.hasOwn(stored, "maxContinuations") ? { maxContinuations: DEFAULT_CAPS.maxContinuations } : {}) } as unknown as WorkCaps);
}

/**
 * The base branch a work's repository is based on (anima #372). A repository named in `repoBases` uses its own
 * base (matched without regard to case); every other repository keeps the configured default. There is no
 * auto-detection: a base that is wrong or has no tracking upstream still fails closed.
 */
export function baseForRepo(repoBases: Record<string, string> | undefined, fallback: string, repo: string): string {
  return repoBases?.[repo.toLowerCase()] ?? fallback;
}
