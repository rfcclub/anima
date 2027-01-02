/**
 * The count of infrastructure drops in a row for one issue (#1529), kept alone in this file so gdp-wired can read it.
 * Its laws are checked by `__tests__/work/infra-drop-cap.test.ts`.
 */

/** `infra`: an order dropped for an infrastructure cause. `done`: a finished order. `answered`: a person's comment. `other`: anything else. */
export type InfraDropEvent = "infra" | "done" | "answered" | "other";

/** Infrastructure drops in a row after which the lane stops ordering the issue. */
export const INFRA_DROP_CAP = 6;

// gdp: law the count stays within the cap: failed >= 0 and failed <= 6 implies result <= 6
// gdp: law an infrastructure drop below the cap adds one: event == "infra" and failed >= 0 and failed < 6 implies result == failed + 1
// gdp: law a capped issue stays capped on a drop: event == "infra" and failed == 6 implies result == 6
// gdp: law only a finished order or a person clears the count: failed >= 0 and failed <= 6 and result < failed implies (event == "done" or event == "answered")
// gdp: law other events change nothing: failed >= 0 and failed <= 6 and event == "other" implies result == failed
export function countInfraDrop(failed: number, event: InfraDropEvent): number {
  if (event === "infra") return failed < 6 ? failed + 1 : 6;
  if (event === "done" || event === "answered") return 0;
  return failed;
}
