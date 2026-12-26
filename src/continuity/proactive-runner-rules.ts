/**
 * The decision rules behind the proactive preparation run (#1344), kept alone in this file so gdp-wired can read
 * it. Its laws are checked by `__tests__/continuity/proactive-runner.test.ts`.
 *
 * Every flag is 0 or 1. A result kind is a number:
 *   0 silent (chosen rest), 1 candidate, 2 refusal, 3 provider error, 4 parse failure, 5 source unavailable,
 *   6 permission denied, 7 limit exceeded (budget), 8 cancelled, 9 stale generation or scope.
 * A ledger state code is the one `proactive-candidate-rules.ts` uses: 3 silent, 4 refused, 5 failed,
 * 6 budget_blocked, 7 would_deliver, 10 cancelled.
 */

// gdp: law a run starts only when scope, generation, reservation and claim all hold: scopeMatch == 1 and generationCurrent == 1 and reservationHeld == 1 and claimed == 1 implies result == 1
// gdp: law another scope never runs: scopeMatch != 1 implies result == 0
// gdp: law a stale owner generation never runs: generationCurrent != 1 implies result == 0
// gdp: law a run without a budget reservation never runs: reservationHeld != 1 implies result == 0
// gdp: law a run without its own claim never runs: claimed != 1 implies result == 0
// gdp: law the run answer is always zero or one: result >= 0 and result <= 1
export function admitRun(scopeMatch: number, generationCurrent: number, reservationHeld: number, claimed: number): number {
  return scopeMatch === 1 && generationCurrent === 1 && reservationHeld === 1 && claimed === 1 ? 1 : 0;
}

// gdp: law a cancellation always ends cancelled, whatever the run said: cancelled == 1 implies result == 8
// gdp: law a stale generation at completion never keeps the run result: cancelled == 0 and generationCurrent != 1 implies result == 9
// gdp: law another scope at completion never keeps the run result: cancelled == 0 and scopeMatch != 1 implies result == 9
// gdp: law a current, in-scope, uncancelled completion keeps the run result: cancelled == 0 and scopeMatch == 1 and generationCurrent == 1 implies result == kind
// gdp: law a candidate never survives a stale generation or a cancellation: kind == 1 and (generationCurrent != 1 or cancelled == 1) implies result != 1
export function completionKind(kind: number, scopeMatch: number, generationCurrent: number, cancelled: number): number {
  if (cancelled === 1) return 8;
  if (scopeMatch !== 1 || generationCurrent !== 1) return 9;
  return kind;
}

// gdp: law a chosen silence settles as silent: kind == 0 implies result == 3
// gdp: law a candidate settles as the shadow would-deliver outcome: kind == 1 implies result == 7
// gdp: law a refusal settles as refused: kind == 2 implies result == 4
// gdp: law a provider error settles as failed: kind == 3 implies result == 5
// gdp: law a parse failure settles as failed: kind == 4 implies result == 5
// gdp: law an unavailable source settles as failed, never as silent: kind == 5 implies result == 5
// gdp: law a denied permission settles as failed, never as silent: kind == 6 implies result == 5
// gdp: law a limit overrun settles as budget_blocked: kind == 7 implies result == 6
// gdp: law a cancelled run settles as cancelled: kind == 8 implies result == 10
// gdp: law a stale run settles as cancelled: kind == 9 implies result == 10
// gdp: law only a silent result settles as silent: kind >= 0 and kind <= 9 and result == 3 implies kind == 0
// gdp: law only a candidate settles as would-deliver: kind >= 0 and kind <= 9 and result == 7 implies kind == 1
// gdp: law a run result never settles as delivered or unknown: kind >= 0 and kind <= 9 implies result != 8 and result != 9
export function settlementState(kind: number): number {
  if (kind === 0) return 3;
  if (kind === 1) return 7;
  if (kind === 2) return 4;
  if (kind >= 3 && kind <= 6) return 5;
  if (kind === 7) return 6;
  return 10;
}

// gdp: law a run within every limit stays within limits: tokensUsed <= tokenLimit and callsUsed <= callLimit implies result == 1
// gdp: law a token overrun leaves the limits: tokensUsed > tokenLimit implies result == 0
// gdp: law a call overrun leaves the limits: callsUsed > callLimit implies result == 0
export function withinLimits(tokensUsed: number, tokenLimit: number, callsUsed: number, callLimit: number): number {
  return tokensUsed <= tokenLimit && callsUsed <= callLimit ? 1 : 0;
}
