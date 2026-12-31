/**
 * Watching the operator's env file for a provider slot change while the server runs (#1334). The slot settings are
 * read once at start; this re-reads them on each poll and applies a changed value, so the operator can move slots
 * without restarting the server and interrupting claimed orders.
 *
 * A value that cannot be read or names a provider the host does not have is refused as a whole: one report is
 * logged for that value, and the slots already in use stay. A value that reads the same as last time is not
 * resolved or reported again, so a refused value does not fill the log.
 */
import { existsSync } from "node:fs";
import { readEnvFile, resolveAnimaEnvFile } from "./env-file";
import {
  LANE_SLOT_ENV_KEYS,
  laneSlotEnvFingerprint,
  resolveLaneSlots,
  sameLaneSlots,
  type LaneProvider,
  type KiroSlotConfig,
  type ResolvedLaneSlots,
  type ResolveLaneSlotsDeps,
} from "./lane-providers";

/**
 * The slot settings as the operator last wrote them: the process env, with every slot key the env file sets laid
 * over it. A key the file does not mention keeps its process value, so a deployment that names the slots in its
 * service unit or in another env file keeps working; a line the file does set is the one a run-time change reads.
 */
export function readLaneSlotEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const path = resolveAnimaEnvFile(env);
  const out: Record<string, string | undefined> = { ...env };
  if (!existsSync(path)) return out;
  const file = readEnvFile(path);
  for (const key of LANE_SLOT_ENV_KEYS) {
    if (Object.hasOwn(file, key)) out[key] = file[key];
  }
  return out;
}

export interface LaneSlotReloaderOptions {
  /** The slots in use at start, so the first poll of the same value is a no-op. */
  initial: ResolvedLaneSlots;
  /** Reads the env values the slot settings come from. Default: the operator's env file. */
  readEnv?: () => Record<string, string | undefined>;
  /** Resolves and validates a value; the same parser the start uses. */
  resolve?: (env: Record<string, string | undefined>) => Promise<ResolvedLaneSlots | { error: string }>;
  /** Applies a new slot list: the next claim reads it. */
  apply: (next: ResolvedLaneSlots) => void;
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface LaneSlotReloader {
  /** One poll: reads the env and applies a changed value, or reports why it was refused. */
  poll(): Promise<"unchanged" | "applied" | "refused">;
}

/** `resolveLaneSlots` wired to the host's provider factory and repository visibility. */
export function laneSlotResolver(deps: ResolveLaneSlotsDeps): (env: Record<string, string | undefined>) => Promise<ResolvedLaneSlots | { error: string }> {
  return (env) => resolveLaneSlots(env, deps);
}

export function createLaneSlotReloader(options: LaneSlotReloaderOptions): LaneSlotReloader {
  const readEnv = options.readEnv ?? (() => readLaneSlotEnv());
  const resolve = options.resolve ?? ((env) => resolveLaneSlots(env, {
    create: async () => {
      throw new Error("no provider factory supplied for a run-time slot change");
    },
  }));
  let current: ResolvedLaneSlots = options.initial;
  let lastFingerprint = laneSlotEnvFingerprint(readEnv());
  let inFlight: Promise<"unchanged" | "applied" | "refused"> | undefined;

  const run = async (): Promise<"unchanged" | "applied" | "refused"> => {
    const env = readEnv();
    const fingerprint = laneSlotEnvFingerprint(env);
    if (fingerprint === lastFingerprint) return "unchanged";
    lastFingerprint = fingerprint;
    const resolved = await resolve(env);
    if ("error" in resolved) {
      options.log?.("error", "order lane slot change refused; keeping the current slots", { error: resolved.error });
      return "refused";
    }
    const next: ResolvedLaneSlots = {
      ...(resolved.lanes ? { lanes: resolved.lanes } : {}),
      ...(resolved.kiroConfig ? { kiroConfig: resolved.kiroConfig } : {}),
    };
    if (sameLaneSlots(current.lanes, next.lanes) && sameKiroConfig(current.kiroConfig, next.kiroConfig)) {
      // The env value changed but names the same slots (formatting, spacing, a reordered entry): the fingerprint
      // advanced, so say once that nothing moved instead of dropping the edit silently.
      options.log?.("info", "order lane slot change resolved to the same slots", { slots: laneSlotLogField(current.lanes) });
      return "unchanged";
    }
    current = next;
    options.apply(next);
    return "applied";
  };

  return {
    poll() {
      // One poll at a time: two overlapping reads of the same change would report it twice.
      inFlight ??= run().finally(() => { inFlight = undefined; });
      return inFlight;
    },
  };
}

function sameKiroConfig(a: KiroSlotConfig | undefined, b: KiroSlotConfig | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.binary === b.binary && a.budget === b.budget && a.trust === b.trust && a.repos.join(",") === b.repos.join(",") && a.privateRepos.join(",") === b.privateRepos.join(",");
}

/** The slot list as the log line names it: `provider/model=slots` entries in the order they fill. */
export function laneSlotLogField(lanes: readonly LaneProvider[] | undefined): string {
  return lanes ? lanes.map((lane) => `${lane.provider}/${lane.model}=${lane.slots}`).join(",") : "";
}
