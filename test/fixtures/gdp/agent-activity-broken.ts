// Negative control for src/mesh-a2a/agent-activity-rules.ts: a restart that keeps the turn count, a handoff that
// releases the order, and a level that calls an agent without evidence idle, so gdp-wired must refuse all three.
export type ActivityEvent = "turn_start" | "turn_end" | "claim" | "handoff" | "release" | "finish" | "restart";

// gdp: law a restart leaves no turn running: event == "restart" and turns >= 0 and turns <= 8 implies result == 0
export function nextTurns(turns: number, event: ActivityEvent): number {
  if (event === "turn_start") return turns < 8 ? turns + 1 : 8;
  if (event === "turn_end") return turns > 0 ? turns - 1 : 0;
  return turns;
}

// gdp: law a handoff keeps holding the order: event == "handoff" implies result == 1
// gdp: law a release or finish lets the order go: (event == "release" or event == "finish") implies result == 0
export function nextHeld(held: number, event: ActivityEvent): number {
  if (event === "claim") return 1;
  if (event === "release" || event === "finish" || event === "restart") return 0;
  return held;
}

// gdp: law no evidence means unknown: seen == 0 implies result == 0
export function activityLevel(seen: number, held: number, turns: number): number {
  if (held === 1 || turns > 0) return 2;
  return 1;
}
