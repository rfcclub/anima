// Negative control for src/work/reorder-count.ts: the count passes the cap and an infrastructure drop clears it, so
// gdp-wired must refuse both laws.
export type ChainEvent = "failed" | "done" | "answered" | "other";

// gdp: law the count stays within the cap: failed <= 3 implies result <= 3
// gdp: law only a finished order or a person clears the count: failed <= 3 and result < failed implies (event == "done" or event == "answered")
export function countFailedChain(failed: number, event: ChainEvent): number {
  if (event === "failed") return failed + 1;
  return 0;
}
