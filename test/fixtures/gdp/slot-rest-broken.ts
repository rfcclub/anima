// Negative control for the slot rest rule in src/work/lane-slots.ts: a resting slot and a slot at its cap still take
// a claim, so gdp-wired must refuse those laws.

// gdp: law a resting slot takes no claim: running >= 0 and now < restUntil implies result == running
// gdp: law a slot at its cap takes no claim: running >= slots implies result == running
// gdp: law an awake slot below its cap takes a claim: now >= restUntil and running >= 0 and running < slots implies result == running + 1
export function claimAt(running: number, slots: number, restUntil: number, now: number): number {
  return running + 1;
}
