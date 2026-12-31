import { kiroSlotTakes } from "./kiro-repo-rule";
import { laneSlotKey } from "./lane-slots";

/**
 * Which provider or external adapter each order-lane slot uses. Each entry names a provider (or the `kiro`
 * slot kind), a model, and the number of slots it gets; the lane runs at most the sum of those slots, and several
 * slots may share one provider. Unset means the single provider of the work config, as before.
 */
export interface ProviderLaneSlot {
  kind?: "provider";
  provider: string;
  model: string;
  slots: number;
}

export interface KiroLaneSlot {
  kind: "kiro";
  provider: "kiro";
  model: "auto";
  slots: number;
  /** `--approval-mode trust` stays off by default; opt in per slot (`kiro:auto:<slots>:trust`). */
  trust: boolean;
  repos?: readonly string[];
  /**
   * Review lane only (#1466): the lane file named no repository allow-list, so the slot takes every repository the
   * review lane covers. A work slot never sets it; an empty work allow-list still refuses every order.
   */
  anyRepo?: boolean;
}

export type LaneProvider = ProviderLaneSlot | KiroLaneSlot;

export interface KiroSlotConfig {
  binary: string;
  repos: string[];
  /** Repositories a work slot takes even when they are not public: the operator's explicit opt-in. */
  privateRepos: string[];
  budget?: number;
  trust: boolean;
}


export const LANE_PROVIDERS_ENV = "ANIMA_WORK_ORDER_PROVIDERS";
export const KIRO_BIN_ENV = "ANIMA_WORK_ORDER_KIRO_BIN";
export const KIRO_REPOS_ENV = "ANIMA_WORK_ORDER_KIRO_REPOS";
export const KIRO_PRIVATE_REPOS_ENV = "ANIMA_WORK_ORDER_KIRO_PRIVATE_REPOS";
export const KIRO_BUDGET_ENV = "ANIMA_WORK_ORDER_KIRO_BUDGET";
export const KIRO_TRUST_ENV = "ANIMA_WORK_ORDER_KIRO_TRUST";
export const MAX_LANE_SLOTS = 32;

const DISALLOWED_SLOT_CHARS_RE = /[\s\u0000-\u001f\u007f]/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A comma-separated `owner/repo` list from one env value, without repeats. */
function parseRepoList(env: Readonly<Record<string, string | undefined>>, key: string): { list: string[] } | { error: string } {
  const list: string[] = [];
  const seen = new Set<string>();
  for (const part of env[key]?.trim() ? env[key]!.split(",") : []) {
    const entry = part.trim();
    if (!entry || !REPO_NAME_RE.test(entry) || entry.includes("..")) {
      return { error: `${key}: invalid repository entry "${entry}" (expected owner/repo)` };
    }
    if (!seen.has(entry.toLowerCase())) {
      seen.add(entry.toLowerCase());
      list.push(entry);
    }
  }
  return { list };
}

/**
 * Parses external Kiro slot environment variables (`ANIMA_WORK_ORDER_KIRO_*`).
 */
export function parseKiroSlotConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { config: KiroSlotConfig } | { error: string } {
  let binary = "kirocrew";
  const rawBin = env[KIRO_BIN_ENV];
  if (rawBin !== undefined) {
    const trimmed = rawBin.trim();
    if (!trimmed || /[\r\n\u0000]/.test(trimmed)) {
      return { error: `${KIRO_BIN_ENV}: binary path must be non-empty without control characters` };
    }
    binary = trimmed;
  }

  const listed = parseRepoList(env, KIRO_REPOS_ENV);
  if ("error" in listed) return listed;
  const optedIn = parseRepoList(env, KIRO_PRIVATE_REPOS_ENV);
  if ("error" in optedIn) return optedIn;

  let budget: number | undefined;
  const rawBudget = env[KIRO_BUDGET_ENV];
  if (rawBudget?.trim()) {
    const parsed = Number(rawBudget.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: `${KIRO_BUDGET_ENV}: budget must be a positive finite number` };
    }
    budget = parsed;
  }

  let trust = false;
  const rawTrust = env[KIRO_TRUST_ENV];
  if (rawTrust !== undefined && rawTrust.trim() !== "") {
    const normalized = rawTrust.trim().toLowerCase();
    if (normalized === "true") trust = true;
    else if (normalized === "false") trust = false;
    else return { error: `${KIRO_TRUST_ENV}: trust must be "true" or "false"` };
  }

  return {
    config: {
      binary,
      repos: listed.list,
      privateRepos: optedIn.list,
      ...(budget !== undefined ? { budget } : {}),
      trust,
    },
  };
}

/**
 * Case-insensitive exact match against the Kiro repository allow-list.
 * Returns false when the allow-list is unset or empty.
 */
export function isKiroRepoAllowed(repo: string, allowList: readonly string[] | undefined): boolean {
  if (!allowList || allowList.length === 0) return false;
  const needle = repo.trim().toLowerCase();
  if (!needle) return false;
  return allowList.some((entry) => entry.trim().toLowerCase() === needle);
}

/**
 * Reads `provider:model:slots` and `kiro:auto:slots[:trust]` entries separated by commas.
 * For `provider:model:slots`, the provider ends at the first ":" and the slot count starts at the last,
 * so a model name may contain ":". One bad entry refuses the whole value: half a lane layout is not one.
 */
export function parseLaneProviders(raw: string | undefined): { lanes: LaneProvider[] } | { error: string } | null {
  if (!raw?.trim()) return null;
  const lanes: LaneProvider[] = [];
  let total = 0;
  for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
    if (entry.startsWith("kiro:")) {
      const parts = entry.split(":");
      if (parts.length !== 3 && parts.length !== 4) {
        return { error: `bad entry "${entry}": expected kiro:auto:slots[:trust]` };
      }
      const [, model, count, flag] = parts as [string, string, string, string?];
      const slots = Number(count);
      if (model !== "auto") {
        return { error: `bad entry "${entry}": kiro slot model must be "auto"` };
      }
      if (!/^\d+$/.test(count) || slots < 1) {
        return { error: `bad entry "${entry}": expected kiro:auto:slots[:trust] with slots of 1 or more` };
      }
      if (flag !== undefined && flag !== "trust") {
        return { error: `bad entry "${entry}": unknown kiro slot option "${flag}"` };
      }
      total += slots;
      lanes.push({ kind: "kiro", provider: "kiro", model: "auto", slots, trust: flag === "trust" });
      continue;
    }

    const first = entry.indexOf(":");
    const last = entry.lastIndexOf(":");
    const provider = entry.slice(0, first);
    const model = entry.slice(first + 1, last);
    const count = entry.slice(last + 1);
    const slots = Number(count);
    if (
      first < 0 ||
      last <= first ||
      !provider ||
      !model ||
      DISALLOWED_SLOT_CHARS_RE.test(provider) ||
      DISALLOWED_SLOT_CHARS_RE.test(model) ||
      !/^\d+$/.test(count) ||
      slots < 1
    ) {
      return { error: `bad entry "${entry}": expected provider:model:slots with slots of 1 or more` };
    }
    total += slots;
    lanes.push({ provider, model, slots });
  }
  if (lanes.length === 0) return { error: "no entries" };
  if (total > MAX_LANE_SLOTS) return { error: `${total} slots in all; the limit is ${MAX_LANE_SLOTS}` };
  return { lanes };
}

/** The first provider the host cannot create, or null. A typo would otherwise fail every order given that slot. */
export async function unknownLaneProvider(
  lanes: readonly LaneProvider[],
  create: (config: { type: string; model: string }) => Promise<unknown>,
): Promise<string | null> {
  for (const lane of lanes) {
    if (lane.kind === "kiro") continue;
    try {
      await create({ type: lane.provider, model: lane.model });
    } catch {
      return lane.provider;
    }
  }
  return null;
}

/**
 * Validates provider slots individually and drops only unknown providers instead of wiping out the whole layout.
 */
export async function filterKnownLaneProviders(
  lanes: readonly LaneProvider[],
  create: (config: { type: string; model: string }) => Promise<unknown>,
): Promise<{ lanes: LaneProvider[]; unknown: string[] }> {
  const valid: LaneProvider[] = [];
  const unknown: string[] = [];
  for (const lane of lanes) {
    if (lane.kind === "kiro") {
      valid.push(lane);
      continue;
    }
    try {
      await create({ type: lane.provider, model: lane.model });
      valid.push(lane);
    } catch {
      unknown.push(lane.provider);
    }
  }
  return { lanes: valid, unknown };
}

/** The env keys that decide the slot list (#1334); a change to any of them is a slot change. */
export const LANE_SLOT_ENV_KEYS = [
  LANE_PROVIDERS_ENV,
  KIRO_BIN_ENV,
  KIRO_REPOS_ENV,
  KIRO_PRIVATE_REPOS_ENV,
  KIRO_BUDGET_ENV,
  KIRO_TRUST_ENV,
] as const;

/**
 * A fingerprint of the slot settings, so a poll that reads the same value as last time does nothing and reports
 * nothing: the operator sees one log line per change, not one per poll.
 */
export function laneSlotEnvFingerprint(env: Readonly<Record<string, string | undefined>>): string {
  return LANE_SLOT_ENV_KEYS.map((key) => `${key}=${env[key] ?? ""}`).join("\n");
}

/** Whether two slot lists fill the same slots the same way. */
export function sameLaneSlots(
  a: readonly LaneProvider[] | undefined,
  b: readonly LaneProvider[] | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  if (a.length !== b.length) return false;
  return a.every((lane, i) => laneSlotKey(lane) === laneSlotKey(b[i]!) && lane.slots === b[i]!.slots);
}

/**
 * The repositories the work lane's Kiro slots take. The start and the run-time slot change both read this, so the two
 * cannot drift. `excluded` hears about each listed repository that is left out.
 */
export async function kiroWorkRepos(
  config: Pick<KiroSlotConfig, "repos" | "privateRepos">,
  visibility: (repo: string) => Promise<string | undefined>,
  excluded?: (repo: string, visibility: string) => void,
): Promise<string[]> {
  const taken: string[] = [];
  const seen = new Set<string>();
  for (const repo of [...config.repos, ...config.privateRepos]) {
    if (seen.has(repo.toLowerCase())) continue;
    seen.add(repo.toLowerCase());
    const optedIn = isKiroRepoAllowed(repo, config.privateRepos);
    const seenAs = optedIn ? "not read" : ((await visibility(repo)) ?? "unknown");
    if (kiroSlotTakes(isKiroRepoAllowed(repo, config.repos), seenAs === "public", optedIn)) taken.push(repo);
    else excluded?.(repo, seenAs);
  }
  return taken;
}

export interface ResolveLaneSlotsDeps {
  create: (config: { type: string; model: string }) => Promise<unknown>;
  /** Whether a repository is public, for the kiro allow-list. Anything but "public" is not public. */
  repositoryVisibility?: (repo: string) => Promise<string>;
}

export interface ResolvedLaneSlots {
  /** Undefined when the value is unset: the lane falls back to the single configured provider. */
  lanes?: LaneProvider[];
  kiroConfig?: KiroSlotConfig;
}

/**
 * Reads the slot list at run time (#1334), from the same env value the start reads, with the same parsers. Unlike
 * start-up, which keeps whatever part of the value is usable, a change that cannot be read, names a provider the
 * host does not have, or has a bad kiro setting is refused as a whole: the operator gets one reported reason and
 * the slots already in use stay.
 */
export async function resolveLaneSlots(
  env: Readonly<Record<string, string | undefined>>,
  deps: ResolveLaneSlotsDeps,
): Promise<ResolvedLaneSlots | { error: string }> {
  const parsed = parseLaneProviders(env[LANE_PROVIDERS_ENV]);
  if (parsed && "error" in parsed) return { error: `${LANE_PROVIDERS_ENV}: ${parsed.error}` };
  if (!parsed) return {};
  const filtered = await filterKnownLaneProviders(parsed.lanes, deps.create);
  if (filtered.unknown.length > 0) {
    return { error: `${LANE_PROVIDERS_ENV}: unknown provider(s) ${filtered.unknown.join(",")}` };
  }
  let lanes = filtered.lanes;
  let kiroConfig: KiroSlotConfig | undefined;
  if (lanes.some((lane) => lane.kind === "kiro")) {
    const kiro = parseKiroSlotConfig(env);
    if ("error" in kiro) return { error: kiro.error };
    kiroConfig = kiro.config;
    const taken = await kiroWorkRepos(kiroConfig, async (repo) => deps.repositoryVisibility?.(repo));
    lanes = lanes.map((lane) => (lane.kind === "kiro" ? { ...lane, repos: taken } : lane));
  }
  return { lanes, ...(kiroConfig ? { kiroConfig } : {}) };
}
