// Negative control for src/continuity/proactive-trigger-rules.ts: an admission that ignores the allowed hours and
// the budget, a charge past the reservation, and a cooldown that never holds, so gdp-wired must refuse these laws.

// gdp: law an occurrence outside the allowed hours is never admitted, urgent or not: insideHours != 1 implies result == 0
// gdp: law an exhausted budget never admits and so never reserves: budgetFits != 1 implies result == 0
export function admitOccurrence(
  optedIn: number,
  scopeMatch: number,
  generationCurrent: number,
  due: number,
  cooldownPast: number,
  insideHours: number,
  budgetFits: number,
  cancelled: number,
): number {
  return optedIn === 1 && scopeMatch === 1 && generationCurrent === 1 && due === 1 && cancelled === 0 ? 1 : 0;
}

// gdp: law a run cannot be charged more than it reserved: usageKnown == 1 and reserved >= 0 and used > reserved implies result == reserved
export function settledAmount(reserved: number, used: number, usageKnown: number): number {
  return used;
}

// gdp: law inside the cooldown nothing is admitted: now < cooldownUntil implies result == 0
export function pastCooldown(now: number, cooldownUntil: number): number {
  return 1;
}
