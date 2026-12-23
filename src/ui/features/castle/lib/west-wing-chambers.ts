import { ROSTER_AGENTS, buildWingChambers } from "./chambers";
import type { MapSprite } from "./map-sprites";

// West Wing chambers derived from data/colony.json (explicit `wing: "west"`
// when any agent sets `wing`, otherwise the first 8 roster entries).
export const WEST_WING_CHAMBERS: MapSprite[] = buildWingChambers(ROSTER_AGENTS, "west");
