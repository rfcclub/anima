/**
 * Work lane kinds (anima #741, work-provided-lane).
 *
 * A work belongs to one lane kind. An `anima` work is carried by an in-process session on a provider profile,
 * exactly as before this intent. A `provided` work is carried by an external agent that joined as a job claimer
 * with its own tokens: it holds only the broker capability for the allow-listed publishing operations, it must
 * checkpoint (push the work branch with a handoff note) at a configured cadence, and it ends a work by handing it
 * back with a stop cause. A work without a lane value is an `anima` work, so existing records keep their meaning.
 */

export type LaneKind = "anima" | "provided";

/** Legacy records have no lane value: they are in-process works. */
export function laneOf(value: unknown): LaneKind {
  return value === "provided" ? "provided" : "anima";
}

/** How a provided session says why it stopped. `done` is the normal end of the work. */
export type ProvidedStopCause = "out_of_budget" | "blocked" | "done";

export function isProvidedStopCause(value: unknown): value is ProvidedStopCause {
  return value === "out_of_budget" || value === "blocked" || value === "done";
}

/** Why a claimer was refused the work, or `null` when the lane kinds agree. */
export function laneMismatch(workLane: unknown, claimerLane: unknown): string | null {
  const work = laneOf(workLane);
  const claimer = laneOf(claimerLane);
  return work === claimer ? null : `claimer lane ${claimer} cannot claim a ${work} work`;
}

/**
 * Caps for a provided session (anima #741). They are separate from the in-process caps: a provided session
 * never spends the work's wall time or session allowance, and the work's `maxSessions` does not bound it.
 */
export interface ProvidedCaps {
  /** How often the session must push a checkpoint; the loss from a sudden stop is bounded by this. */
  checkpointEveryMs: number;
  /** How long the host waits for any sign of the session before treating it as silent and ending it. */
  maxSilentMs: number;
  /** How many provided sessions one work may have. */
  maxSessionsPerWork: number;
}

export const DEFAULT_PROVIDED_CAPS: Readonly<ProvidedCaps> = Object.freeze({
  checkpointEveryMs: 10 * 60_000,
  maxSilentMs: 30 * 60_000,
  maxSessionsPerWork: 6,
});

const PROVIDED_CAP_KEYS = Object.keys(DEFAULT_PROVIDED_CAPS) as Array<keyof ProvidedCaps>;

/** Validates provided caps; a missing, non-finite or non-positive limit is rejected, never defaulted. */
export function parseProvidedCaps(input: Partial<ProvidedCaps> = {}): ProvidedCaps {
  for (const key of Object.keys(input)) {
    if (!(PROVIDED_CAP_KEYS as string[]).includes(key)) throw new RangeError(`unknown provided cap ${key}`);
  }
  const out = {} as ProvidedCaps;
  for (const key of PROVIDED_CAP_KEYS) {
    const value = input[key] ?? DEFAULT_PROVIDED_CAPS[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`provided cap ${key} must be a finite positive integer, got ${String(value)}`);
    }
    out[key] = value;
  }
  return out;
}
