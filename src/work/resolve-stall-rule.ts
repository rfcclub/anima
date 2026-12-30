/**
 * The count behind the unchanged-head cap (#1380, #1450), kept alone in this file so gdp-wired can read it. Its laws
 * are checked by `__tests__/work/resolve-review-stall.test.ts`. The count stops at the cap of two.
 */

/** `done-unchanged` (#1477): a finished order that left the head and the feedback fingerprint as they were; it counts like a drop. */
/** `dropped`: a drop with the same reason on the same head. `feedback-changed`, `done`: the hold is lifted. */
export type StallEvent = "dropped" | "done-unchanged" | "feedback-changed" | "done";

// gdp: law the count stays within the cap: drops <= 2 implies result <= 2
// gdp: law a drop below the cap adds one: event == "dropped" and drops < 2 implies result == drops + 1
// gdp: law a finished order with nothing changed below the cap adds one: event == "done-unchanged" and drops < 2 implies result == drops + 1
// gdp: law a held pull request stays held on an unchanged finish: event == "done-unchanged" and drops == 2 implies result == 2
// gdp: law a held pull request stays held on a drop: event == "dropped" and drops == 2 implies result == 2
// gdp: law only new feedback or a finished order lifts the hold: drops <= 2 and result < drops implies (event == "feedback-changed" or event == "done")
// gdp: law new feedback lifts the hold: event == "feedback-changed" implies result == 0
export function stallStep(drops: number, event: StallEvent): number {
  if (event === "dropped" || event === "done-unchanged") return drops < 2 ? drops + 1 : 2;
  return 0;
}

/** True once the count reaches the cap: no further order is made. */
export function resolveStallHeld(drops: number): boolean {
  return drops >= 2;
}
