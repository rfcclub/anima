/**
 * The counting rules behind the activity an agent reports on its mesh heartbeat (#1314), kept alone in this file so
 * gdp-wired can read it. Its laws are checked by `__tests__/mesh-a2a/agent-activity.test.ts`.
 *
 * `turns`: turns running now, 0 to 8. `held`: 1 while the agent holds a work or review order, else 0. Events:
 * turn_start, turn_end, claim, handoff, release, finish, restart. A handoff keeps the agent holding work: the
 * continuation order is still carried, so `held` stays 1. A restart forgets everything: a crashed process never
 * stays `working`.
 */
export type ActivityEvent = "turn_start" | "turn_end" | "claim" | "handoff" | "release" | "finish" | "restart";

// gdp: law the turn count stays within its bounds: turns >= 0 and turns <= 8 implies result >= 0 and result <= 8
// gdp: law a turn start below the cap adds one: event == "turn_start" and turns >= 0 and turns < 8 implies result == turns + 1
// gdp: law a turn end never goes below zero: event == "turn_end" and turns >= 0 and turns <= 8 implies result >= 0
// gdp: law a restart leaves no turn running: event == "restart" and turns >= 0 and turns <= 8 implies result == 0
// gdp: law order events leave the turn count alone: (event == "claim" or event == "handoff" or event == "release" or event == "finish") and turns >= 0 and turns <= 8 implies result == turns
export function nextTurns(turns: number, event: ActivityEvent): number {
  if (event === "turn_start") return turns < 8 ? turns + 1 : 8;
  if (event === "turn_end") return turns > 0 ? turns - 1 : 0;
  if (event === "restart") return 0;
  return turns;
}

// gdp: law a claim holds the order: event == "claim" implies result == 1
// gdp: law a handoff keeps holding the order: event == "handoff" implies result == 1
// gdp: law a release or finish lets the order go: (event == "release" or event == "finish") implies result == 0
// gdp: law a restart holds no order: event == "restart" implies result == 0
// gdp: law a turn event leaves the order alone: (event == "turn_start" or event == "turn_end") and (held == 0 or held == 1) implies result == held
export function nextHeld(held: number, event: ActivityEvent): number {
  if (event === "claim" || event === "handoff") return 1;
  if (event === "release" || event === "finish" || event === "restart") return 0;
  return held;
}

/**
 * `seen`: 1 once this process has observed any event. `result`: 0 unknown, 1 idle, 2 working.
 */
// gdp: law no evidence means unknown: seen == 0 implies result == 0
// gdp: law a held order or a running turn means working: seen == 1 and (held == 1 or turns > 0) implies result == 2
// gdp: law evidence of nothing running means idle: seen == 1 and held == 0 and turns <= 0 implies result == 1
export function activityLevel(seen: number, held: number, turns: number): number {
  if (seen !== 1) return 0;
  if (held === 1 || turns > 0) return 2;
  return 1;
}
