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
}

export type LaneProvider = ProviderLaneSlot | KiroLaneSlot;

export interface KiroSlotConfig {
  binary: string;
  repos: string[];
  budget?: number;
  trust: boolean;
}

export const LANE_PROVIDERS_ENV = "ANIMA_WORK_ORDER_PROVIDERS";
export const KIRO_BIN_ENV = "ANIMA_WORK_ORDER_KIRO_BIN";
export const KIRO_REPOS_ENV = "ANIMA_WORK_ORDER_KIRO_REPOS";
export const KIRO_BUDGET_ENV = "ANIMA_WORK_ORDER_KIRO_BUDGET";
export const KIRO_TRUST_ENV = "ANIMA_WORK_ORDER_KIRO_TRUST";
export const MAX_LANE_SLOTS = 32;

const DISALLOWED_SLOT_CHARS_RE = /[\s\u0000-\u001f\u007f]/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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

  const repos: string[] = [];
  const seenRepos = new Set<string>();
  const rawRepos = env[KIRO_REPOS_ENV];
  if (rawRepos?.trim()) {
    for (const part of rawRepos.split(",")) {
      const entry = part.trim();
      if (!entry || !REPO_NAME_RE.test(entry) || entry.includes("..")) {
        return { error: `${KIRO_REPOS_ENV}: invalid repository entry "${entry}" (expected owner/repo)` };
      }
      const key = entry.toLowerCase();
      if (!seenRepos.has(key)) {
        seenRepos.add(key);
        repos.push(entry);
      }
    }
  }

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
      repos,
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
