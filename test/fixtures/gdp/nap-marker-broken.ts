// Negative control for src/session/nap-marker.ts: a failed pass still advances the marker, and a pass over older turns
// moves it backward, so gdp-wired must refuse both laws.
export type NapOutcome = "wrote" | "nothing" | "failed";

// gdp: law a failed pass leaves the marker alone: outcome == "failed" implies result == marker
// gdp: law the marker never moves backward: result >= marker
export function nextNapMarker(marker: number, lastTurnId: number, outcome: NapOutcome): number {
  if (outcome === "failed") return lastTurnId;
  return lastTurnId;
}
