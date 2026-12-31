/**
 * The advance rule behind the per-session nap marker (#1427), kept alone in this file so gdp-wired can read it. Its laws
 * are checked by `__tests__/session/nap-marker.test.ts`.
 *
 * `marker`: the highest turn id already napped for one agent, session and channel (0 when none). `lastTurnId`: the
 * highest turn id of the pass that just ended. `outcome`: `"wrote"` (beams appended), `"nothing"` (no keyword match) or
 * `"failed"` (the append threw).
 */
export type NapOutcome = "wrote" | "nothing" | "failed";

// gdp: law a failed pass leaves the marker alone: outcome == "failed" implies result == marker
// gdp: law the marker never moves backward: result >= marker
// gdp: law a successful pass reaches its last turn: outcome != "failed" and lastTurnId >= marker implies result == lastTurnId
// gdp: law a pass over older turns changes nothing: outcome != "failed" and lastTurnId < marker implies result == marker
export function nextNapMarker(marker: number, lastTurnId: number, outcome: NapOutcome): number {
  if (outcome === "failed") return marker;
  return lastTurnId >= marker ? lastTurnId : marker;
}
