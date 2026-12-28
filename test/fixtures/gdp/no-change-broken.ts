// Negative control for src/work/no-change-rule.ts: the count never stops at the hold and a session that changed
// something does not clear it, so gdp-wired must refuse both laws.
export type NoChangeEvent = "changed" | "unchanged" | "unknown";

// gdp: law the count stays within the hold: prior >= 0 and prior <= 2 implies result <= 2
// gdp: law a session that changed something clears the count: event == "changed" implies result == 0
// gdp: law a session whose head could not be read keeps the count: prior >= 0 and prior <= 2 and event == "unknown" implies result == prior
export function countNoChange(prior: number, event: NoChangeEvent): number {
  if (event === "unchanged") return prior + 1;
  if (event === "unknown") return 0;
  return prior;
}
