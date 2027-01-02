/**
 * What the host does when an implement session ends without changing anything (#1444), kept alone in this file so
 * gdp-wired can read it. Its laws are checked by `__tests__/work/no-change-hold.test.ts`.
 */

/** `changed`: the session left a commit, a push or a pull request. `unchanged`: it ended with a clean tree and the head it started on. `unknown`: the tree head could not be read, so nobody can tell; the count stays as it was. */
export type NoChangeEvent = "changed" | "unchanged" | "unknown";

/** Sessions in a row that changed nothing, counted up to the hold. 0: none. 1: one retry may follow. 2: held. */
export const NO_CHANGE_HOLD_AT = 2;

// gdp: law the count stays within the hold: prior >= 0 and prior <= 2 implies result <= 2
// gdp: law a session that changed something clears the count: event == "changed" implies result == 0
// gdp: law a session with no change adds one below the hold: event == "unchanged" and prior >= 0 and prior < 2 implies result == prior + 1
// gdp: law a held issue stays held: event == "unchanged" and prior == 2 implies result == 2
// gdp: law a session whose head could not be read keeps the count: prior >= 0 and prior <= 2 and event == "unknown" implies result == prior
// gdp: law a retry follows only a first session with no change: prior >= 0 and prior <= 2 and event != "unknown" and result == 1 implies prior == 0
export function countNoChange(prior: number, event: NoChangeEvent): number {
  if (event === "changed") return 0;
  if (event === "unknown") return prior;
  return prior < 2 ? prior + 1 : 2;
}

/** What the order just before a new one ended with. `infra`: a drop for an infrastructure cause. `other`: anything else, or a person's comment, or a finished order. */
export type NoChangeCarryEvent = "infra" | "other";

// gdp: law a carried count stays within the hold: prior >= 0 and prior <= 2 implies result <= 2
// gdp: law an infrastructure drop keeps the count: prior >= 0 and prior <= 2 and event == "infra" implies result == prior
// gdp: law only an infrastructure drop keeps a count: prior >= 1 and prior <= 2 and result == prior implies event == "infra"
// gdp: law a carry never raises the count: prior >= 0 and prior <= 2 implies result <= prior
export function carryNoChange(prior: number, event: NoChangeCarryEvent): number {
  if (event === "infra") return prior < 0 ? 0 : prior > 2 ? 2 : prior;
  return 0;
}
