/**
 * The decision rules behind proactive shadow delivery (#1345), kept alone in this file so gdp-wired can read it.
 * Its laws are checked by `__tests__/continuity/proactive-shadow.test.ts`.
 *
 * Every flag is 0 or 1. A shadow result is a number that reuses the candidate state codes:
 *   1 held, 2 suppressed, 3 silent, 7 would_deliver.
 * Nothing here can be 8 (delivered) or 9 (unknown): a shadow outcome is never a send.
 */

// gdp: law a revalidation holds only when every fact holds: historyKnown == 1 and generationCurrent == 1 and sourceFresh == 1 and preferenceCurrent == 1 and notHandled == 1 and notCancelled == 1 implies result == 1
// gdp: law unknown owner history never revalidates: historyKnown != 1 implies result == 0
// gdp: law a stale owner generation never revalidates: generationCurrent != 1 implies result == 0
// gdp: law a stale or missing source never revalidates: sourceFresh != 1 implies result == 0
// gdp: law an updated preference never revalidates: preferenceCurrent != 1 implies result == 0
// gdp: law an already handled or declined candidate never revalidates: notHandled != 1 implies result == 0
// gdp: law a cancellation never revalidates: notCancelled != 1 implies result == 0
// gdp: law the revalidation answer is always zero or one: result >= 0 and result <= 1
export function revalidationHolds(
  historyKnown: number,
  generationCurrent: number,
  sourceFresh: number,
  preferenceCurrent: number,
  notHandled: number,
  notCancelled: number,
): number {
  if (historyKnown !== 1) return 0;
  if (generationCurrent !== 1) return 0;
  if (sourceFresh !== 1) return 0;
  if (preferenceCurrent !== 1) return 0;
  if (notHandled !== 1) return 0;
  if (notCancelled !== 1) return 0;
  return 1;
}

// gdp: law shadow admission needs the feature on, the configured scope, authorization, a current revalidation, allowed hours, no earlier record and an atomic claim: enabled == 1 and scopeMatch == 1 and authorized == 1 and revalidated == 1 and insideHours == 1 and notRecorded == 1 and claimed == 1 implies result == 1
// gdp: law a disabled feature never admits: enabled != 1 implies result == 0
// gdp: law another scope never admits: scopeMatch != 1 implies result == 0
// gdp: law an unauthorized candidate never admits: authorized != 1 implies result == 0
// gdp: law no current revalidation never admits: revalidated != 1 implies result == 0
// gdp: law outside the allowed hours never admits: insideHours != 1 implies result == 0
// gdp: law an already recorded candidate never admits again: notRecorded != 1 implies result == 0
// gdp: law a lost claim never admits: claimed != 1 implies result == 0
// gdp: law the admission answer is always zero or one: result >= 0 and result <= 1
export function admitShadow(
  enabled: number,
  scopeMatch: number,
  authorized: number,
  revalidated: number,
  insideHours: number,
  notRecorded: number,
  claimed: number,
): number {
  if (enabled !== 1) return 0;
  if (scopeMatch !== 1) return 0;
  if (authorized !== 1) return 0;
  if (revalidated !== 1) return 0;
  if (insideHours !== 1) return 0;
  if (notRecorded !== 1) return 0;
  if (claimed !== 1) return 0;
  return 1;
}

// gdp: law unknown owner history is held, never delivered and never suppressed: historyKnown != 1 implies result == 1
// gdp: law a cancellation is suppressed: historyKnown == 1 and notCancelled != 1 implies result == 2
// gdp: law a stale owner generation is suppressed: historyKnown == 1 and notCancelled == 1 and generationCurrent != 1 implies result == 2
// gdp: law an updated preference is suppressed: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent != 1 implies result == 2
// gdp: law an already handled or declined candidate is suppressed: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled != 1 implies result == 2
// gdp: law unknown facts are held: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown != 1 implies result == 1
// gdp: law outside the allowed hours is held: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown == 1 and insideHours != 1 implies result == 1
// gdp: law a stale or missing source is held: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown == 1 and insideHours == 1 and sourceFresh != 1 implies result == 1
// gdp: law a candidate with nothing to say is silent: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown == 1 and insideHours == 1 and sourceFresh == 1 and hasContent != 1 implies result == 3
// gdp: law every fact holding is the shadow would-deliver result: historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown == 1 and insideHours == 1 and sourceFresh == 1 and hasContent == 1 implies result == 7
// gdp: law only a full set of facts is would-deliver: result == 7 implies historyKnown == 1 and notCancelled == 1 and generationCurrent == 1 and preferenceCurrent == 1 and notHandled == 1 and factsKnown == 1 and insideHours == 1 and sourceFresh == 1 and hasContent == 1
// gdp: law a shadow result is held, suppressed, silent or would-deliver, never delivered or unknown: result == 1 or result == 2 or result == 3 or result == 7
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
  if (historyKnown !== 1) return 1;
  if (notCancelled !== 1) return 2;
  if (generationCurrent !== 1) return 2;
  if (preferenceCurrent !== 1) return 2;
  if (notHandled !== 1) return 2;
  if (factsKnown !== 1) return 1;
  if (insideHours !== 1) return 1;
  if (sourceFresh !== 1) return 1;
  if (hasContent !== 1) return 3;
  return 7;
}
