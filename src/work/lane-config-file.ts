/**
 * One operator file for the work lane and the review lane (#1358). It names, per lane, the providers the lane uses,
 * how many slots each gets, and the priority between them, and the server re-reads it while it runs.
 *
 * ```json
 * {
 *   "work":   [{ "provider": "claude", "model": "opus", "slots": 2, "priority": 10 },
 *             { "provider": "gemini", "model": "pro", "slots": 1 }],
 *   "review": [{ "provider": "claude", "model": "sonnet", "slots": 2 }]
 * }
 * ```
 *
 * `priority` is a number, higher first, default 0; entries of equal priority keep the order of the file. The list is
 * returned in priority order, and a lane fills its slots in list order, so the first entry takes the next order first.
 * A lane the file does not name keeps its other source (the env slot list for work, the reviewer's own provider for
 * review). The file is one operator-only path: the lane's agents get no tool that writes it.
 *
 * A file that cannot be read, does not parse, names an unknown provider or breaks a limit is refused as a whole, and
 * the settings in use stay. A file that reads the same as last time is not parsed or reported again.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_LANE_SLOTS, sameLaneSlots, unknownLaneProvider, type LaneProvider } from "./lane-providers";

export type LaneName = "work" | "review";
export const LANE_NAMES: readonly LaneName[] = ["work", "review"];

/** Where the operator's lane file lives: `ANIMA_LANES_FILE`, else `$ANIMA_HOME/lanes.json`, else `~/.anima/lanes.json`. */
export function resolveLaneConfigFile(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.ANIMA_LANES_FILE?.trim()) return env.ANIMA_LANES_FILE.trim();
  const home = env.ANIMA_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".anima");
  return join(home, "lanes.json");
}

/** The lane lists the file sets. A lane the file does not name is absent. */
export type LaneConfig = Partial<Record<LaneName, LaneProvider[]>>;

const PROVIDER_RE = /^[^\s\u0000-\u001f\u007f:]+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MODEL_RE = /^[^\s\u0000-\u001f\u007f]+$/;

function parseLane(lane: LaneName, value: unknown): { lanes: LaneProvider[] } | { error: string } {
  if (!Array.isArray(value) || value.length === 0) return { error: `${lane}: expected a non-empty list of providers` };
  const entries: Array<{ lane: LaneProvider; priority: number; index: number }> = [];
  let total = 0;
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `${lane}[${index}]: expected an object` };
    const entry = raw as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!["provider", "model", "slots", "priority", "repos"].includes(key)) return { error: `${lane}[${index}]: unknown field "${key}"` };
    }
    const { provider, model, slots, priority } = entry;
    if (typeof provider !== "string" || !PROVIDER_RE.test(provider)) return { error: `${lane}[${index}]: provider must be a name without spaces or ":"` };
    if (provider === "kiro" && lane !== "review") return { error: `${lane}[${index}]: the kiro slot kind is set in the env file, not here` };
    if (entry.repos !== undefined && provider !== "kiro") return { error: `${lane}[${index}]: repos is only for the kiro slot kind` };
    if (typeof model !== "string" || !MODEL_RE.test(model)) return { error: `${lane}[${index}]: model must be a name without spaces` };
    if (typeof slots !== "number" || !Number.isSafeInteger(slots) || slots < 1) return { error: `${lane}[${index}]: slots must be a whole number of 1 or more` };
    if (priority !== undefined && (typeof priority !== "number" || !Number.isFinite(priority))) return { error: `${lane}[${index}]: priority must be a number` };
    total += slots;
    if (provider === "kiro") {
      if (model !== "auto") return { error: `${lane}[${index}]: the kiro slot model must be "auto"` };
      // Review has its own repository allow-list; unset means every repository the review lane covers (#1466).
      // The slot never runs with trust approval: a review session must not change anything outside its checkout.
      const repos = entry.repos;
      let list: string[] | undefined;
      if (repos !== undefined) {
        if (!Array.isArray(repos) || repos.length === 0) return { error: `${lane}[${index}]: repos must be a non-empty list of owner/repo` };
        list = [];
        for (const repo of repos) {
          if (typeof repo !== "string" || !REPO_RE.test(repo) || repo.includes("..")) return { error: `${lane}[${index}]: invalid repository "${String(repo)}" (expected owner/repo)` };
          if (!list.some((r) => r.toLowerCase() === repo.toLowerCase())) list.push(repo);
        }
      }
      entries.push({
        lane: { kind: "kiro", provider: "kiro", model: "auto", slots, trust: false, ...(list ? { repos: list } : { anyRepo: true }) },
        priority: priority === undefined ? 0 : (priority as number),
        index,
      });
      continue;
    }
    entries.push({ lane: { provider, model, slots }, priority: priority === undefined ? 0 : (priority as number), index });
  }
  if (total > MAX_LANE_SLOTS) return { error: `${lane}: ${total} slots in all; the limit is ${MAX_LANE_SLOTS}` };
  entries.sort((a, b) => b.priority - a.priority || a.index - b.index);
  return { lanes: entries.map((e) => e.lane) };
}

/** Parses the file text. A bad lane refuses the whole file: half a layout is not one. */
export function parseLaneConfig(text: string): LaneConfig | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { error: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "expected an object with a work and/or review list" };
  const obj = json as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(LANE_NAMES as readonly string[]).includes(key)) return { error: `unknown lane "${key}"` };
  }
  const out: LaneConfig = {};
  for (const lane of LANE_NAMES) {
    if (!Object.hasOwn(obj, lane)) continue;
    const parsed = parseLane(lane, obj[lane]);
    if ("error" in parsed) return { error: parsed.error };
    out[lane] = parsed.lanes;
  }
  if (Object.keys(out).length === 0) return { error: "names neither a work nor a review lane" };
  return out;
}

/** The file text, `null` when the file is absent, or an error when it exists and cannot be read. */
export function readLaneConfigText(path: string): string | null | { error: string } {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8");
  } catch (error) {
    return { error: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface LaneConfigReaderDeps {
  /** Whether the host can create a provider; a name it cannot is refused. */
  create: (config: { type: string; model: string }) => Promise<unknown>;
}

/** Reads, parses and checks the file. `null` means the file is absent. */
export async function loadLaneConfig(
  path: string,
  deps: LaneConfigReaderDeps,
  readText: (path: string) => string | null | { error: string } = readLaneConfigText,
): Promise<LaneConfig | { error: string } | null> {
  const text = readText(path);
  if (text === null) return null;
  if (typeof text !== "string") return text;
  const parsed = parseLaneConfig(text);
  if ("error" in parsed) return parsed;
  for (const lane of LANE_NAMES) {
    const lanes = parsed[lane];
    if (!lanes) continue;
    const unknown = await unknownLaneProvider(lanes, deps.create);
    if (unknown) return { error: `${lane}: unknown provider ${unknown}` };
  }
  return parsed;
}

export interface LaneConfigReloaderOptions {
  lane: LaneName;
  path: string;
  /** The list in use at start, so the first poll of the same file is a no-op. */
  initial: readonly LaneProvider[] | undefined;
  create: LaneConfigReaderDeps["create"];
  /** Reads the file text; default reads the disk. */
  readText?: (path: string) => string | null | { error: string };
  /** Applies a new list: the next claim reads it. Orders already running are not touched. */
  apply: (next: LaneProvider[]) => void;
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface LaneConfigReloader {
  poll(): Promise<"unchanged" | "applied" | "refused">;
}

export function laneConfigLogField(lanes: readonly LaneProvider[]): string {
  return lanes.map((lane) => `${lane.provider}/${lane.model}=${lane.slots}`).join(",");
}

/**
 * Re-reads the file on each poll for one lane. A removed file or a file that no longer names this lane leaves the
 * settings in use as they are, and an invalid file is logged once and refused.
 */
export function createLaneConfigReloader(options: LaneConfigReloaderOptions): LaneConfigReloader {
  const readText = options.readText ?? readLaneConfigText;
  let current: readonly LaneProvider[] | undefined = options.initial;
  let lastText: string | null | undefined;
  const initialText = readText(options.path);
  lastText = typeof initialText === "string" || initialText === null ? initialText : undefined;
  let inFlight: Promise<"unchanged" | "applied" | "refused"> | undefined;

  const run = async (): Promise<"unchanged" | "applied" | "refused"> => {
    const text = readText(options.path);
    if (text !== null && typeof text !== "string") {
      options.log?.("error", `${options.lane} lane file change refused; keeping the current slots`, { error: text.error });
      return "refused";
    }
    if (text === lastText) return "unchanged";
    lastText = text;
    if (text === null) return "unchanged";
    const loaded = await loadLaneConfig(options.path, { create: options.create }, () => text);
    if (loaded && "error" in loaded) {
      options.log?.("error", `${options.lane} lane file change refused; keeping the current slots`, { error: loaded.error });
      return "refused";
    }
    const next = loaded?.[options.lane];
    if (!next) return "unchanged";
    if (sameLaneSlots(current, next)) {
      options.log?.("info", `${options.lane} lane file resolved to the same slots`, { slots: laneConfigLogField(next) });
      return "unchanged";
    }
    current = next;
    options.apply(next);
    options.log?.("info", `${options.lane} lane providers changed`, { slots: laneConfigLogField(next) });
    return "applied";
  };

  return {
    poll() {
      inFlight ??= run().finally(() => { inFlight = undefined; });
      return inFlight;
    },
  };
}
