// Negative control for src/continuity/proactive-candidate-rules.ts: a terminal record changes state, a stale
// generation writes, a possibly dispatched delivery stays active, and recovery rewrites a terminal record, so
// gdp-wired must refuse these laws.
export type CandidateEvent = "hold" | "revalidate" | "silent" | "delivered";

// gdp: law a terminal state never changes: state >= 2 and state <= 9 implies result == state
export function nextCandidateState(state: number, event: CandidateEvent): number {
  if (event === "silent") return 3;
  if (event === "hold") return 1;
  return state;
}

// gdp: law a stale generation never writes: writeGeneration != currentGeneration implies result == 0
export function admitFencedWrite(currentGeneration: number, writeGeneration: number, activeClaim: number, state: number): number {
  return 1;
}

// gdp: law a possibly dispatched delivery becomes unknown: claimType == 1 and dispatched == 1 implies result == 2
export function recoveryDecision(claimType: number, dispatched: number, expired: number): number {
  if (expired === 1) return 1;
  return 0;
}

// gdp: law recovery never rewrites a terminal occurrence: state >= 2 and state <= 9 implies result == 0
export function recoveryRewritesCandidate(state: number): number {
  return 1;
}
