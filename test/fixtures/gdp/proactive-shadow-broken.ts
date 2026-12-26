// Negative control for src/continuity/proactive-shadow-rules.ts: an admission that ignores the allowed hours, a
// revalidation that ignores a stale source, and an outcome that turns unknown history into would-deliver, so
// gdp-wired must refuse these laws.

// gdp: law outside the allowed hours never admits: insideHours != 1 implies result == 0
export function admitShadow(
  enabled: number,
  scopeMatch: number,
  authorized: number,
  revalidated: number,
  insideHours: number,
  notRecorded: number,
  claimed: number,
): number {
  return enabled === 1 && scopeMatch === 1 && authorized === 1 && revalidated === 1 && notRecorded === 1 && claimed === 1 ? 1 : 0;
}

// gdp: law a stale or missing source never revalidates: sourceFresh != 1 implies result == 0
export function revalidationHolds(
  historyKnown: number,
  generationCurrent: number,
  sourceFresh: number,
  preferenceCurrent: number,
  notHandled: number,
  notCancelled: number,
): number {
  return historyKnown === 1 && generationCurrent === 1 && preferenceCurrent === 1 && notHandled === 1 && notCancelled === 1 ? 1 : 0;
}

// gdp: law unknown owner history is held, never delivered and never suppressed: historyKnown != 1 implies result == 1
export function shadowOutcome(
  historyKnown: number,
  generationCurrent: number,
  preferenceCurrent: number,
  notHandled: number,
  notCancelled: number,
  factsKnown: number,
  insideHours: number,
  sourceFresh: number,
  hasContent: number,
): number {
  return generationCurrent === 1 && preferenceCurrent === 1 ? 7 : 2;
}
