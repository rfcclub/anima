/**
 * The admission and budget rules behind the proactive idle trigger (#1343), kept alone in this file so gdp-wired
 * can read it. Its laws are checked by `__tests__/continuity/proactive-trigger.test.ts`.
 *
 * Every flag is 0 or 1. Times are integer milliseconds; a minute of day is 0..1439. A cap, a request and an
 * amount spent are non-negative integers in one unit (calls, tokens or milliseconds).
 */

// gdp: law an unconfirmed owner history is unknown, never idle: historyKnown == 0 implies result == 0
// gdp: law a non-positive idle interval is never due: idleMs < 1 implies result == 0
// gdp: law silence shorter than the idle interval is not due: historyKnown == 1 and idleMs >= 1 and now - lastActivity < idleMs implies result == 0
// gdp: law silence of at least the idle interval is due: historyKnown == 1 and idleMs >= 1 and now - lastActivity >= idleMs implies result == 1
export function isDue(historyKnown: number, now: number, lastActivity: number, idleMs: number): number {
  if (historyKnown !== 1) return 0;
  if (idleMs < 1) return 0;
  return now - lastActivity >= idleMs ? 1 : 0;
}

// gdp: law inside the cooldown nothing is admitted: now < cooldownUntil implies result == 0
// gdp: law at or past the cooldown end admission may proceed: now >= cooldownUntil implies result == 1
export function pastCooldown(now: number, cooldownUntil: number): number {
  return now >= cooldownUntil ? 1 : 0;
}

// gdp: law a window that starts before it ends holds its start minute: start < end and minute >= start and minute < end implies result == 1
// gdp: law a window that starts before it ends excludes minutes before it: start < end and minute < start implies result == 0
// gdp: law a window that starts before it ends excludes its end minute and after: start < end and minute >= end implies result == 0
// gdp: law a window that wraps past midnight holds late minutes: start > end and minute >= start implies result == 1
// gdp: law a window that wraps past midnight holds early minutes: start > end and minute < end implies result == 1
// gdp: law a window that wraps past midnight excludes the gap: start > end and minute >= end and minute < start implies result == 0
// gdp: law an empty window holds nothing: start == end implies result == 0
export function insideWindow(minute: number, start: number, end: number): number {
  if (start === end) return 0;
  if (start < end) return minute >= start && minute < end ? 1 : 0;
  return minute >= start || minute < end ? 1 : 0;
}

// gdp: law an unset cap admits nothing: cap < 1 implies result == 0
// gdp: law an unset request admits nothing: request < 1 implies result == 0
// gdp: law a request past the remaining cap does not fit: cap >= 1 and request >= 1 and spent + request > cap implies result == 0
// gdp: law a request within the remaining cap fits: cap >= 1 and request >= 1 and spent >= 0 and spent + request <= cap implies result == 1
export function fitsCap(spent: number, request: number, cap: number): number {
  if (cap < 1) return 0;
  if (request < 1) return 0;
  if (spent < 0) return 0;
  return spent + request <= cap ? 1 : 0;
}

// gdp: law a call shortfall refuses the reservation: calls == 0 implies result == 0
// gdp: law a token shortfall refuses the reservation: tokens == 0 implies result == 0
// gdp: law a time shortfall refuses the reservation: time == 0 implies result == 0
// gdp: law all three caps fitting admits the reservation: calls == 1 and tokens == 1 and time == 1 implies result == 1
export function admitReservation(calls: number, tokens: number, time: number): number {
  return calls === 1 && tokens === 1 && time === 1 ? 1 : 0;
}

// gdp: law only the current generation is current: observed != current implies result == 0
// gdp: law a generation before the first owner event is never current: current < 1 implies result == 0
// gdp: law the observed generation equal to the current one is current: observed == current and current >= 1 implies result == 1
export function generationIsCurrent(observed: number, current: number): number {
  if (current < 1) return 0;
  return observed === current ? 1 : 0;
}

// gdp: law a pending or held occurrence from an older generation is cancelled: state >= 0 and state <= 1 and occurrenceGeneration < currentGeneration implies result == 1
// gdp: law an occurrence of the current generation stays: occurrenceGeneration >= currentGeneration implies result == 0
// gdp: law a terminal occurrence is never cancelled: state >= 2 implies result == 0
export function cancelsOnGeneration(state: number, occurrenceGeneration: number, currentGeneration: number): number {
  if (state < 0 || state > 1) return 0;
  return occurrenceGeneration < currentGeneration ? 1 : 0;
}

// gdp: law an occurrence is admitted only when every condition holds and the reservation is made in the same step: optedIn == 1 and scopeMatch == 1 and generationCurrent == 1 and due == 1 and cooldownPast == 1 and insideHours == 1 and budgetFits == 1 and cancelled == 0 implies result == 1
// gdp: law an agent that is not opted in is never admitted: optedIn != 1 implies result == 0
// gdp: law another scope is never admitted: scopeMatch != 1 implies result == 0
// gdp: law a stale generation is never admitted: generationCurrent != 1 implies result == 0
// gdp: law an occurrence that is not due is never admitted: due != 1 implies result == 0
// gdp: law an occurrence inside the cooldown is never admitted: cooldownPast != 1 implies result == 0
// gdp: law an occurrence outside the allowed hours is never admitted, urgent or not: insideHours != 1 implies result == 0
// gdp: law an exhausted budget never admits and so never reserves: budgetFits != 1 implies result == 0
// gdp: law a cancelled occurrence is never admitted again: cancelled == 1 implies result == 0
// gdp: law the admission answer is always zero or one: result >= 0 and result <= 1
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
  if (optedIn !== 1) return 0;
  if (scopeMatch !== 1) return 0;
  if (generationCurrent !== 1) return 0;
  if (due !== 1) return 0;
  if (cooldownPast !== 1) return 0;
  if (insideHours !== 1) return 0;
  if (budgetFits !== 1) return 0;
  if (cancelled !== 0) return 0;
  return 1;
}

// gdp: law a run whose usage is unknown, such as a crash, counts as spent in full: usageKnown == 0 implies result == reserved
// gdp: law a run that reports usage within its reservation is charged what it used: usageKnown == 1 and used >= 0 and used <= reserved implies result == used
// gdp: law a run cannot be charged more than it reserved: usageKnown == 1 and reserved >= 0 and used > reserved implies result == reserved
// gdp: law a negative report is charged nothing: usageKnown == 1 and reserved >= 0 and used < 0 implies result == 0
// gdp: law the charge stays within the reservation: reserved >= 0 implies result >= 0 and result <= reserved
export function settledAmount(reserved: number, used: number, usageKnown: number): number {
  if (usageKnown !== 1) return reserved;
  if (used < 0) return 0;
  if (used > reserved) return reserved;
  return used;
}
