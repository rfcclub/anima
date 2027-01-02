// Negative control for carryNoChange in src/work/no-change-rule.ts: a drop for another cause clears the count, and a
// person's comment keeps it, so gdp-wired must refuse both laws.
export type NoChangeCarryEvent = "infra" | "other";

// gdp: law an infrastructure drop keeps the count: prior >= 0 and prior <= 2 and event == "infra" implies result == prior
// gdp: law only an infrastructure drop keeps a count: prior >= 1 and prior <= 2 and result == prior implies event == "infra"
export function carryNoChange(prior: number, event: NoChangeCarryEvent): number {
  if (event === "infra") return 0;
  return prior;
}
