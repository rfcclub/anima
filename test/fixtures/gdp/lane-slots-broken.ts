// Negative control for src/work/lane-slots.ts: a claim above the cap starts anyway and a finish goes below zero,
// so gdp-wired must refuse both laws.
export type SlotEvent = "claim" | "finish";

// gdp: law a claim below the cap takes the slot: event == "claim" and running >= 0 and running < slots implies result == running + 1
// gdp: law a claim at or above the cap starts nothing: event == "claim" and running >= 0 and running >= slots implies result == running
// gdp: law a finish frees one slot: event == "finish" and running > 0 implies result == running - 1
// gdp: law a finish never goes below zero: event == "finish" and running == 0 implies result == 0
export function nextRunning(running: number, slots: number, event: SlotEvent): number {
  if (event === "claim") return running + 1;
  return running - 1;
}
