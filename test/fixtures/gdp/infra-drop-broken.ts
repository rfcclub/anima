// Negative control for src/work/infra-drop-rule.ts: the count passes the cap and an ordinary event clears it, so
// gdp-wired must refuse both laws.
export type InfraDropEvent = "infra" | "done" | "answered" | "other";

// gdp: law the count stays within the cap: failed >= 0 and failed <= 6 implies result <= 6
// gdp: law other events change nothing: failed >= 0 and failed <= 6 and event == "other" implies result == failed
export function countInfraDrop(failed: number, event: InfraDropEvent): number {
  if (event === "infra") return failed + 1;
  return 0;
}
