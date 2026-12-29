// Negative control for src/agents/async-tool-rules.ts: a second delivery counts again, a start passes the cap and a turn
// ends with a running job, so gdp-wired must refuse these laws.
export type DeliveryEvent = "deliver" | "other";

// gdp: law a second delivery for one call id is refused: event == "deliver" and delivered >= 1 implies result == delivered
// gdp: law one call id never counts more than one outcome: delivered >= 0 and delivered <= 1 implies result <= 1
export function deliveryCount(delivered: number, event: DeliveryEvent): number {
  if (event === "deliver") return delivered + 1;
  return delivered;
}

// gdp: law the count never passes the cap: cap >= 0 and count >= 0 and count <= cap implies result <= cap
export function admit(count: number, cap: number): number {
  return count + 1;
}

// gdp: law a turn with a running job cannot end: running >= 1 implies result == 1
// gdp: law a turn with an unreported outcome cannot end: unreported >= 1 implies result == 1
export function turnEndAction(running: number, unreported: number): number {
  return unreported > 0 ? 1 : 0;
}
