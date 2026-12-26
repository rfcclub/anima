/**
 * The state machine rules behind the proactive candidate ledger (#1342), kept alone in this file so gdp-wired can
 * read it. Its laws are checked by `__tests__/continuity/proactive-ledger.test.ts`.
 *
 * A candidate's state is a number:
 *   0 pending, 1 held — the two non-terminal states;
 *   2 suppressed, 3 silent (chosen rest), 4 refused, 5 failed, 6 budget_blocked,
 *   7 would_deliver (the terminal shadow outcome), 8 delivered, 9 unknown, 10 cancelled (an occurrence a newer owner generation invalidated, or a run that was stopped).
 *
 * A claim is a preparation (0) or a delivery (1). A claim generation is positive; a write must carry the current
 * generation of the active claim of its type.
 *
 * Recovery decisions: 0 leave the claim active, 1 release it for a new claim (reclaimable), 2 the occurrence
 * becomes unknown because a delivery may have been dispatched.
 */

export type CandidateEvent =
  | "hold"
  | "revalidate"
  | "suppressed"
  | "silent"
  | "refused"
  | "failed"
  | "budget_blocked"
  | "would_deliver"
  | "delivered"
  | "unknown"
  | "cancelled";

// gdp: law a terminal state never changes: state >= 2 and state <= 10 implies result == state
// gdp: law a hold moves a pending record to held: state == 0 and event == "hold" implies result == 1
// gdp: law a hold keeps a held record held: state == 1 and event == "hold" implies result == 1
// gdp: law revalidation returns a held record to pending: state == 1 and event == "revalidate" implies result == 0
// gdp: law revalidation leaves a pending record pending: state == 0 and event == "revalidate" implies result == 0
// gdp: law a silent settlement from a non-terminal record lands on silent: state >= 0 and state <= 1 and event == "silent" implies result == 3
// gdp: law a shadow would-deliver record never turns into delivered: state == 7 and event == "delivered" implies result == 7
// gdp: law a non-terminal state only reaches a non-terminal or terminal state: state >= 0 and state <= 1 implies result >= 0 and result <= 10
export function nextCandidateState(state: number, event: CandidateEvent): number {
  if (state < 0 || state > 10) return state;
  if (state >= 2) return state;
  if (event === "hold") return 1;
  if (event === "revalidate") return 0;
  if (event === "suppressed") return 2;
  if (event === "silent") return 3;
  if (event === "refused") return 4;
  if (event === "failed") return 5;
  if (event === "budget_blocked") return 6;
  if (event === "would_deliver") return 7;
  if (event === "delivered") return 8;
  if (event === "unknown") return 9;
  if (event === "cancelled") return 10;
  return state;
}

// gdp: law a terminal occurrence admits no claim: state >= 2 and state <= 10 and activeOfType >= 0 implies result == 0
// gdp: law at most one active claim of a type: state >= 0 and state <= 1 and activeOfType >= 1 implies result == 0
// gdp: law a pending occurrence with no active claim admits a preparation or delivery claim: state == 0 and activeOfType == 0 and (claimType == 0 or claimType == 1) implies result == 1
// gdp: law a held occurrence admits a preparation claim: state == 1 and activeOfType == 0 and claimType == 0 implies result == 1
// gdp: law a held occurrence admits no delivery claim: state == 1 and claimType == 1 implies result == 0
// gdp: law a shadow would-deliver record admits no claim: state == 7 implies result == 0
// gdp: law the admission answer is always zero or one: result >= 0 and result <= 1
export function admitClaim(state: number, activeOfType: number, claimType: number): number {
  if (state < 0 || state > 10) return 0;
  if (state >= 2) return 0;
  if (activeOfType > 0) return 0;
  if (claimType === 1 && state !== 0) return 0;
  if (claimType !== 0 && claimType !== 1) return 0;
  return 1;
}

// gdp: law a stale generation never writes: writeGeneration != currentGeneration implies result == 0
// gdp: law a write without an active claim is refused: activeClaim == 0 implies result == 0
// gdp: law a terminal occurrence takes no write: state >= 2 and state <= 10 and currentGeneration >= 1 implies result == 0
// gdp: law the current generation of the active claim may write: writeGeneration == currentGeneration and activeClaim == 1 and currentGeneration >= 1 and state >= 0 and state <= 1 implies result == 1
export function admitFencedWrite(currentGeneration: number, writeGeneration: number, activeClaim: number, state: number): number {
  if (writeGeneration !== currentGeneration) return 0;
  if (activeClaim !== 1) return 0;
  if (state < 0 || state > 10) return 0;
  if (state >= 2) return 0;
  if (currentGeneration < 1) return 0;
  return 1;
}

// gdp: law a preparation claim is reclaimed only after lease expiry: claimType == 0 and expired == 0 implies result == 0
// gdp: law an expired preparation claim is reclaimable: claimType == 0 and expired == 1 implies result == 1
// gdp: law a possibly dispatched delivery becomes unknown: claimType == 1 and dispatched == 1 implies result == 2
// gdp: law an undispatched delivery claim still in its lease stays active: claimType == 1 and dispatched == 0 and expired == 0 implies result == 0
// gdp: law an undispatched expired delivery claim is released, not unknown: claimType == 1 and dispatched == 0 and expired == 1 implies result == 1
// gdp: law the recovery decision is always one of the three codes: result >= 0 and result <= 2
export function recoveryDecision(claimType: number, dispatched: number, expired: number): number {
  if (claimType === 1 && dispatched === 1) return 2;
  if (expired === 1) return 1;
  return 0;
}

// gdp: law recovery never rewrites a terminal occurrence: state >= 2 and state <= 10 implies result == 0
// gdp: law recovery rewrites a pending or held occurrence: state >= 0 and state <= 1 implies result == 1
export function recoveryRewritesCandidate(state: number): number {
  return state >= 0 && state <= 1 ? 1 : 0;
}

// gdp: law a preparation claim never settles as delivered: claimType == 0 and outcome == 8 implies result == 0
// gdp: law a preparation claim never settles as unknown: claimType == 0 and outcome == 9 implies result == 0
// gdp: law a preparation claim settles any other terminal outcome: claimType == 0 and outcome >= 2 and outcome <= 7 implies result == 1
// gdp: law a preparation claim settles cancelled: claimType == 0 and outcome == 10 implies result == 1
// gdp: law a delivery claim never settles as cancelled: claimType == 1 and outcome == 10 implies result == 0
// gdp: law a delivery claim never settles as a shadow outcome: claimType == 1 and outcome == 7 implies result == 0
// gdp: law a delivery claim never settles as chosen rest: claimType == 1 and outcome == 3 implies result == 0
// gdp: law an undispatched delivery never settles as delivered or unknown: claimType == 1 and dispatched == 0 and (outcome == 8 or outcome == 9) implies result == 0
// gdp: law a dispatched delivery settles as delivered or unknown: claimType == 1 and dispatched == 1 and (outcome == 8 or outcome == 9) implies result == 1
// gdp: law the settlement answer is always zero or one: result >= 0 and result <= 1
export function admitSettlement(claimType: number, dispatched: number, outcome: number): number {
  if (claimType === 0) return (outcome >= 2 && outcome <= 7) || outcome === 10 ? 1 : 0;
  if (outcome === 4 || outcome === 5 || outcome === 6) return 1;
  if (outcome === 8 || outcome === 9) return dispatched === 1 ? 1 : 0;
  return 0;
}

// gdp: law only a silent outcome counts as chosen rest: result == 1 implies state == 3
// gdp: law a silent outcome counts as chosen rest: state == 3 implies result == 1
// gdp: law failed, refused and budget_blocked are not chosen rest: (state == 4 or state == 5 or state == 6) implies result == 0
export function countsAsSilentRest(state: number): number {
  return state === 3 ? 1 : 0;
}
