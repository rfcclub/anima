import { ROSTER_AGENTS, buildWingChambers } from "./chambers";
import type { MapSprite } from "./map-sprites";

// East Wing chambers derived from data/colony.json (explicit `wing: "east"`
// when any agent sets `wing`, otherwise roster entries 9–16).
export const EAST_WING_CHAMBERS: MapSprite[] = buildWingChambers(ROSTER_AGENTS, "east");
