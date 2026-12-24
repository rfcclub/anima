/**
 * The counting rule behind the attempt cap (#1326), kept alone in this file so gdp-wired can read it. Its laws are
 * checked by `__tests__/work/reorder-cap.test.ts`.
 */

/**
 * `failed`: a chain that ended because the work could not be done. `done`: a finished order. `answered`: a comment
 * from a person. `other`: a continuation inside a chain, or a drop caused by infrastructure.
 */
export type ChainEvent = "failed" | "done" | "answered" | "other";

// gdp: law the count stays within the cap: failed <= 3 implies result <= 3
// gdp: law a failed chain below the cap adds one: event == "failed" and failed < 3 implies result == failed + 1
// gdp: law a capped issue stays capped on a failure: event == "failed" and failed == 3 implies result == 3
// gdp: law only a finished order or a person clears the count: failed <= 3 and result < failed implies (event == "done" or event == "answered")
// gdp: law other events change nothing: event == "other" implies result == failed
export function countFailedChain(failed: number, event: ChainEvent): number {
  if (event === "failed") return failed < 3 ? failed + 1 : 3;
  if (event === "done") return 0;
  if (event === "answered") return 0;
  return failed;
}

