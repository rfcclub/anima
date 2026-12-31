// Negative control for src/work/resolve-stall-rule.ts: the count passes the cap and a drop clears it, so gdp-wired
// must refuse the laws.
export type StallEvent = "dropped" | "feedback-changed" | "done";

// gdp: law the count stays within the cap: drops <= 2 implies result <= 2
// gdp: law only new feedback or a finished order lifts the hold: drops <= 2 and result < drops implies (event == "feedback-changed" or event == "done")
export function stallStep(drops: number, event: StallEvent): number {
  if (event === "dropped") return drops < 4 ? drops + 1 : 0;
  return 0;
}
