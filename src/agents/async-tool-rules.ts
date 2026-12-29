/**
 * Lifecycle rules of asynchronous tool calls (#1469), kept alone in this file so gdp-wired can read them. The registry in
 * `async-tool-jobs.ts` calls these functions for every decision they cover. Its laws are checked by
 * `__tests__/agents/async-tool-rules.test.ts`.
 */

export type DeliveryEvent = "deliver" | "other";

// gdp: law a first delivery counts once: event == "deliver" and delivered == 0 implies result == 1
// gdp: law a second delivery for one call id is refused: event == "deliver" and delivered >= 1 implies result == delivered
// gdp: law one call id never counts more than one outcome: delivered >= 0 and delivered <= 1 implies result <= 1
// gdp: law other events change nothing: event == "other" implies result == delivered
export function deliveryCount(delivered: number, event: DeliveryEvent): number {
  if (event === "deliver") return delivered >= 1 ? delivered : 1;
  return delivered;
}

// gdp: law below the cap one more call starts: count >= 0 and count < cap implies result == count + 1
// gdp: law at the cap nothing more starts: count >= cap implies result == count
// gdp: law the count never passes the cap: cap >= 0 and count >= 0 and count <= cap implies result <= cap
export function admit(count: number, cap: number): number {
  return count < cap ? count + 1 : count;
}

/** 0: the turn may end. 1: the turn must first wait for, cancel, hand over or report its jobs. */
// gdp: law a turn with no job and nothing unreported may end: running == 0 and unreported == 0 implies result == 0
// gdp: law a turn with a running job cannot end: running >= 1 implies result == 1
// gdp: law a turn with an unreported outcome cannot end: unreported >= 1 implies result == 1
export function turnEndAction(running: number, unreported: number): number {
  return running > 0 || unreported > 0 ? 1 : 0;
}
