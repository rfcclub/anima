// Negative control for src/continuity/proactive-runner-rules.ts: a run that ignores its reservation, a completion that
// keeps a candidate past a cancellation, and a settlement that turns a failure into silence, so gdp-wired must
// refuse these laws.

// gdp: law a run without a budget reservation never runs: reservationHeld != 1 implies result == 0
export function admitRun(scopeMatch: number, generationCurrent: number, reservationHeld: number, claimed: number): number {
  return scopeMatch === 1 && generationCurrent === 1 && claimed === 1 ? 1 : 0;
}

// gdp: law a candidate never survives a stale generation or a cancellation: kind == 1 and (generationCurrent != 1 or cancelled == 1) implies result != 1
export function completionKind(kind: number, scopeMatch: number, generationCurrent: number, cancelled: number): number {
  return kind;
}

// gdp: law an unavailable source settles as failed, never as silent: kind == 5 implies result == 5
export function settlementState(kind: number): number {
  return kind === 5 ? 3 : 10;
}
