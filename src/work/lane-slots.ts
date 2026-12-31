/**
 * Slot accounting for the work lane and the review lane (#1334, #1358), kept alone in this file so gdp-wired can read it. Its laws are
 * checked by `__tests__/work/lane-slots.test.ts`.
 *
 * A slot is one provider/model pair with a count of how many sessions it may run at once. `running` is how many
 * sessions are on that slot right now; `slots` is the operator's current count for it, which may change while the
 * lane runs.
 *
 * The rule: a claim starts only while `running` is below `slots`, so the lane never starts a session on a slot that
 * is already at its configured count. A change of the slot list carries `running` as it is — sessions already
 * running finish on the slot they started on and are never killed to make the numbers fit — and a shrink takes
 * effect at once for new claims: while `running` is at or above the new count no further claim starts there, and a
 * grow opens the new slots at once. Both lanes run the same worker, so the rule holds for each: a lane never runs more
 * sessions on a slot than its configured count, including while the operator's lane file shrinks it.
 */
export type SlotEvent = "claim" | "finish";

// gdp: law a claim below the cap takes the slot: event == "claim" and running >= 0 and running < slots implies result == running + 1
// gdp: law a claim at or above the cap starts nothing: event == "claim" and running >= 0 and running >= slots implies result == running
// gdp: law a finish frees one slot: event == "finish" and running > 0 implies result == running - 1
// gdp: law a finish never goes below zero: event == "finish" and running == 0 implies result == 0
export function nextRunning(running: number, slots: number, event: SlotEvent): number {
  if (event === "claim") return running < slots ? running + 1 : running;
  if (event === "finish") return running > 0 ? running - 1 : running;
  return running;
}

/**
 * The running count after a claim at `now` (#1466). A slot whose Kiro session just failed rests until `restUntil`, so the
 * order goes to another slot when there is one; a slot at its cap takes nothing, resting or not. Every Kiro review
 * slot also goes through `nextRunning`, so it counts toward the same cap as any other slot.
 */
// gdp: law a resting slot takes no claim: running >= 0 and now < restUntil implies result == running
// gdp: law a slot at its cap takes no claim: running >= slots implies result == running
// gdp: law an awake slot below its cap takes a claim: now >= restUntil and running >= 0 and running < slots implies result == running + 1
export function claimAt(running: number, slots: number, restUntil: number, now: number): number {
  if (now < restUntil) return running;
  return running < slots ? running + 1 : running;
}

/** The part of a lane entry the accounting reads, so this file needs no import. */
export interface SlotEntry {
  kind?: "provider" | "kiro";
  provider: string;
  model: string;
  slots: number;
  trust?: boolean;
  repos?: readonly string[];
  anyRepo?: boolean;
}

/**
 * The identity of a slot across a slot-list change, so a change keeps the running count of every slot it still
 * names. Kiro entries are told apart by their repository allow-list and trust flag, which is what decides which
 * orders they may take and how they run.
 */
export function laneSlotKey(lane: SlotEntry): string {
  if (lane.kind === "kiro") {
    return `kiro/auto:${lane.trust ? "trust" : "plain"}:${lane.anyRepo ? "*" : (lane.repos ?? []).join(",")}`;
  }
  return `${lane.provider}/${lane.model}`;
}

/**
 * How many sessions one slot key may run: the sum over every entry that names it, so two entries naming the same
 * provider and model share one cap instead of each getting the full count.
 */
export function slotsForKey(key: string, lanes: readonly SlotEntry[]): number {
  let total = 0;
  for (const lane of lanes) if (laneSlotKey(lane) === key) total += lane.slots;
  return total;
}
